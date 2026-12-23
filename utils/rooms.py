import asyncio
import json
import time
from utils.redis_apis import getRoomDetails, deleteRoom, ROOM_STATUS_LIVE, ROOM_STATUS_WAITING
from core.database import PLAYER_STATUS_IDLE, set_players_status
from core.redis import redis_client as r, ROOM_TTL_SECONDS, ENDED_ROOM_TTL_SECONDS
from utils.elo import update_elo_for_room


async def publish_room_event(room_id: str, payload: dict):
    event_payload = json.dumps(obj=payload)
    print("payload to ", room_id, ": ", event_payload, "\n")
    await r.publish(channel=f"coden:rooms:{room_id}", message=event_payload)


append_message_script = r.register_script("""
local room_key = KEYS[1]
local sender_id = ARGV[1]
local message_text = ARGV[2]
local timestamp = tonumber(ARGV[3])

local room_json = redis.call("GET", room_key)
if not room_json then
    return nil
end

local room = cjson.decode(room_json)
if room["player1"] ~= sender_id and room["player2"] ~= sender_id then
    return nil
end

if not room["messages"] or type(room["messages"]) ~= "table" then
    room["messages"] = {}
end

local entry = {
    sender_id = sender_id,
    message = message_text,
    timestamp = timestamp
}

table.insert(room["messages"], entry)
local ttl = redis.call("TTL", room_key)
redis.call("SET", room_key, cjson.encode(room))
if ttl > 0 then
    redis.call("EXPIRE", room_key, ttl)
else
    redis.call("EXPIRE", room_key, """ + str(ROOM_TTL_SECONDS) + """)
end
return cjson.encode(entry)
""")


async def save_and_publish_chat(room_id: str, sender_id: str, message: str) -> dict | None:
    text = (message or "").strip()
    if not text:
        return None
    timestamp = time.time()
    saved_raw = await append_message_script(
        keys=[f"coden:rooms:{room_id}"],
        args=[sender_id, text, timestamp],
    )
    if not saved_raw:
        return None
    entry = json.loads(saved_raw)
    payload = {
        "type": "chat",
        "room_id": room_id,
        **entry,
    }
    await publish_room_event(room_id, payload)
    return payload


end_room_script = r.register_script("""
local room_key = KEYS[1]
local expected_status = ARGV[1]
local current_time = tonumber(ARGV[2])

local room_json = redis.call("GET", room_key)

if not room_json then
    return 0
end

local room = cjson.decode(room_json)

if room["status"] ~= expected_status then
    return 0
end

if tonumber(room["ends_at"]) > current_time then
    return 0
end

room["status"] = "ENDED"
room["ended_at"] = current_time

redis.call("SET", room_key, cjson.encode(room))
redis.call("EXPIRE", room_key, """ + str(ENDED_ROOM_TTL_SECONDS) + """)

return 1
""")


forfeit_room_script = r.register_script("""
local room_key = KEYS[1]
local forfeited_by = ARGV[1]
local reason = ARGV[2]
local current_time = tonumber(ARGV[3])

local room_json = redis.call("GET", room_key)
if not room_json then
    return {0}
end

local room = cjson.decode(room_json)
if room["status"] == "ENDED" then
    return {0}
end

local previous_status = room["status"]
local winner = cjson.null
if room["player1"] == forfeited_by and room["player2"] and room["player2"] ~= cjson.null then
    winner = room["player2"]
elseif room["player2"] == forfeited_by and room["player1"] and room["player1"] ~= cjson.null then
    winner = room["player1"]
end

room["status"] = "ENDED"
room["ended_at"] = current_time
room["end_reason"] = reason
room["forfeited_by"] = forfeited_by
room["winner"] = winner

redis.call("SET", room_key, cjson.encode(room))
redis.call("EXPIRE", room_key, """ + str(ENDED_ROOM_TTL_SECONDS) + """)
return {1, previous_status, cjson.encode(room)}
""")


async def forfeit_room(room_id: str, forfeited_by: str, reason: str = "HEARTBEAT_TIMEOUT") -> bool:
    result = await forfeit_room_script(
        keys=[f"coden:rooms:{room_id}"],
        args=[forfeited_by, reason, int(time.time())],
    )
    if not result or int(result[0]) != 1:
        return False

    previous_status = result[1]
    room_data = json.loads(result[2])

    joined_players = [
        pid for pid in (room_data.get("player1"), room_data.get("player2"))
        if pid and room_data.get(pid)
    ]
    await set_players_status(joined_players, PLAYER_STATUS_IDLE)

    winner_id = room_data.get("winner")
    elo_summary = None
    if previous_status == ROOM_STATUS_LIVE:
        elo_summary = await update_elo_for_room(room_data, winner_id=winner_id)

    payload = {
        "type": "GAME_OVER",
        "reason": reason,
        "room_id": room_id,
        "forfeited_by": forfeited_by,
        "winner": winner_id,
    }
    if elo_summary:
        payload.update(elo_summary)

    await publish_room_event(room_id, payload)
    await deleteRoom(room_id)
    return True


all_solved_room_script = r.register_script("""
local room_key = KEYS[1]
local winner_id = ARGV[1]
local current_time = tonumber(ARGV[2])

local room_json = redis.call("GET", room_key)
if not room_json then
    return {0}
end

local room = cjson.decode(room_json)
if room["status"] ~= "LIVE" then
    return {0}
end

room["status"] = "ENDED"
room["ended_at"] = current_time
room["end_reason"] = "ALL_SOLVED"
room["winner"] = winner_id

redis.call("SET", room_key, cjson.encode(room))
redis.call("EXPIRE", room_key, """ + str(ENDED_ROOM_TTL_SECONDS) + """)
return {1, cjson.encode(room)}
""")


async def finish_room_all_solved(room_id: str, winner_id: str) -> bool:
    result = await all_solved_room_script(
        keys=[f"coden:rooms:{room_id}"],
        args=[winner_id, int(time.time())],
    )
    if not result or int(result[0]) != 1:
        return False

    room_data = json.loads(result[1])
    joined_players = [
        pid for pid in (room_data.get("player1"), room_data.get("player2"))
        if pid and room_data.get(pid)
    ]
    await set_players_status(joined_players, PLAYER_STATUS_IDLE)

    elo_summary = await update_elo_for_room(room_data, winner_id=winner_id)
    payload = {
        "type": "GAME_OVER",
        "reason": "ALL_SOLVED",
        "room_id": room_id,
        "winner": winner_id,
    }
    if elo_summary:
        payload.update(elo_summary)

    await publish_room_event(room_id, payload)
    await deleteRoom(room_id)
    return True


async def end_room_if_status(room_id: str, expected_status: str) -> bool:
    rooms_key_prefix = "coden:rooms"
    result = await end_room_script(
        keys=[f"{rooms_key_prefix}:{room_id}"],
        args=[
            expected_status,
            int(time.time()),
        ],
    )

    ended = bool(result)
    if ended:
        room_data = await getRoomDetails(room_id)
        if room_data:
            joined_players = [
                pid for pid in (room_data.get("player1"), room_data.get("player2"))
                if pid and room_data.get(pid)
            ]
            await set_players_status(joined_players, PLAYER_STATUS_IDLE)

    return ended


async def room_timer(room_id: str):
    try:
        room_data = await getRoomDetails(room_id)

        if not room_data or room_data["status"] != ROOM_STATUS_LIVE:
            return

        ends_at = float(room_data["ends_at"])
        while True:
            remaining = ends_at - time.time()
            if remaining <= 0:
                break
            await asyncio.sleep(max(0.05, remaining))

        ended = False
        for _ in range(5):
            ended = await end_room_if_status(
                room_id=room_id,
                expected_status=ROOM_STATUS_LIVE,
            )
            if ended or time.time() > ends_at + 2:
                break
            await asyncio.sleep(0.25)

        if ended:
            await asyncio.sleep(5)
            final_room = await getRoomDetails(room_id)
            payload = {"type": "GAME_OVER", "reason": "TIME_UP", "room_id": room_id}
            if final_room:
                try:
                    elo_summary = await update_elo_for_room(final_room)
                    if elo_summary:
                        payload.update(elo_summary)
                except Exception as exc:
                    print(f"Elo update failed for room {room_id}:", exc)
            await publish_room_event(
                room_id,
                payload,
            )
            await deleteRoom(room_id)

    except asyncio.CancelledError:
        raise


async def opponent_wait_timer(room_id: str, wait_seconds: int):
    try:
        await asyncio.sleep(wait_seconds)

        ended = await end_room_if_status(
            room_id=room_id,
            expected_status=ROOM_STATUS_WAITING,
        )

        if ended:
            await publish_room_event(
                room_id,
                {"type": "OPPONENT_TIMEOUT"},
            )
            await deleteRoom(room_id)

    except asyncio.CancelledError:
        raise
