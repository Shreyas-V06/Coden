import time
import redis.asyncio as redis
from utils.redis_apis import getRoomDetails,ROOM_STATUS_LIVE,ROOM_STATUS_WAITING
import asyncio

r = redis.Redis(host='localhost', port=6379, decode_responses=True)

async def publish_room_event(room_id:str,payload:dict):
    event_payload = json.dumps(obj=payload)
    print("payload to ",room_id,": ", event_payload ,"\n")
    await r.publish(channel=f"coden:rooms:{room_id}", message=event_payload)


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

redis.call("SET", room_key, cjson.encode(room))

return 1
""")


async def end_room_if_status(room_id: str, expected_status: str) -> bool:
    rooms_key_prefix = "coden:rooms"
    result = await end_room_script(
        keys=[f"{rooms_key_prefix}:{room_id}"],
        args=[
            expected_status,
            int(time.time())
        ]
    )

    return bool(result)

async def room_timer(room_id: str):
    try:
        room_data = await getRoomDetails(room_id)

        if not room_data or room_data["status"] != ROOM_STATUS_LIVE:
            return

        remaining = max(0, room_data["ends_at"] - time.time())

        await asyncio.sleep(remaining)

        ended = await end_room_if_status(
            room_id=room_id,
            expected_status=ROOM_STATUS_LIVE
        )

        if ended:
            await asyncio.sleep(5)
            await publish_room_event(
                room_id,
                {"type": "GAME_OVER"}
            )
            # prepare result and publish it

    except asyncio.CancelledError:
        raise

async def opponent_wait_timer(room_id: str, wait_seconds: int):
    try:
        await asyncio.sleep(wait_seconds)

        ended = await end_room_if_status(
            room_id=room_id,
            expected_status=ROOM_STATUS_WAITING
        )

        if ended:
            await publish_room_event(
                room_id,
                {"type": "OPPONENT_TIMEOUT"}
            )

    except asyncio.CancelledError:
        raise