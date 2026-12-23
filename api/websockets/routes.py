import asyncio
import json
import time
from fastapi import WebSocket, APIRouter, status, WebSocketDisconnect
from api.websockets.managers import manager
from api.websockets.managers import game_manager as gm
from utils.general import decode_jwt_token , prepare_payload
from utils.rooms import opponent_wait_timer, forfeit_room, save_and_publish_chat
from utils.redis_apis import (
    addPlayer,
    removePlayer,
    getRoomDetails,
    r as redis_client,
)
from core.database import (
    PLAYER_STATUS_IDLE,
    get_player_status,
    set_player_status,
    claim_player_for_game,
)
from workers.judge import judge_submission, run_sample_code
from core.redis import redis_client as r, ROOM_TTL_SECONDS
router = APIRouter()

HEARTBEAT_INTERVAL: float = 25.0
HEARTBEAT_TIMEOUT: float  = 25.0
RECONNECT_GRACE_SECONDS: float = 120.0  # 2 minutes to reconnect after disconnect
OPPONENT_WAIT: float = 45.0
CUSTOM_OPPONENT_WAIT: float = 30 * 60  # 30 minutes

MATCH_LENGTH = 605


async def heartbeat(websocket: WebSocket, pong_event: asyncio.Event, on_timeout=None):
    while True:
        await asyncio.sleep(delay=HEARTBEAT_INTERVAL)
        pong_event.clear()
        try:
            await websocket.send_json(data={"type": "ping"})
            await asyncio.wait_for(fut=pong_event.wait(), timeout=HEARTBEAT_TIMEOUT)
        except asyncio.TimeoutError:
            if on_timeout is not None:
                await on_timeout()
            await websocket.close(
                code=status.WS_1008_POLICY_VIOLATION,
                reason="Heartbeat timeout",
            )
            break
        except Exception:
            break

# Matchmaking WebSocket

@router.websocket(path="/matchmaking")
async def join_matchmaking(websocket: WebSocket, token: str):
    payload = decode_jwt_token(token=token)
    if payload is None:
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Invalid token",
        )
        return
    player_id = payload["userid"]
    score     = payload["score"]

    player_status = await get_player_status(player_id)
    if player_status is None:
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="User not found",
        )
        return
    if player_status != PLAYER_STATUS_IDLE:
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Player is already in a game",
        )
        return

    await manager.connect(player_id=player_id, websocket=websocket)
    pong_event = asyncio.Event()

    heartbeat_task = asyncio.create_task(coro=heartbeat(websocket, pong_event))
    try:
        await addPlayer(player_id=player_id, player_score=score)
        while True:
            message = await websocket.receive_text()
            if message == "pong":
                pong_event.set()
                continue
            try:
                parsed = json.loads(s=message)
                if isinstance(parsed, dict) and parsed.get("type") == "pong":
                    pong_event.set()
                    continue
            except Exception:
                pass
    except Exception:
        manager.disconnect(player_id=player_id, websocket=websocket)
        if not manager.has_active_connections(player_id=player_id):
            await removePlayer(player_id=player_id)
    finally:
        heartbeat_task.cancel()


PLAYER_JOIN_LUA_SCRIPT = """
local room_json = redis.call("GET", KEYS[1])

if not room_json then
    return {"NOT_FOUND"}
end

local room = cjson.decode(room_json)

local player_id = ARGV[1]
local match_length = tonumber(ARGV[2])
local now = tonumber(ARGV[3])

-- Validate player membership
if player_id ~= room.player1 and player_id ~= room.player2 then
    return {"UNAUTHORIZED"}
end

-- Reject ended rooms
if room.status == "ENDED" then
    return {"ENDED"}
end

-- Register player
room[player_id] = true

local players_joined = 0

if room.player1 and room.player1 ~= cjson.null and room[room.player1] then
    players_joined = players_joined + 1
end

if room.player2 and room.player2 ~= cjson.null and room[room.player2] then
    players_joined = players_joined + 1
end

local event = "NO_CHANGE"

if room.status == "EMPTY" and players_joined == 1 then
    room.status = "WAITING"
    event = "FIRST_PLAYER_JOINED"

elseif room.status == "WAITING" and players_joined == 2 then
    room.status = "LIVE"
    room.ends_at = now + match_length
    event = "MATCH_STARTED"
end

local ttl = redis.call("TTL", KEYS[1])
redis.call("SET", KEYS[1], cjson.encode(room))
if ttl > 0 then
    redis.call("EXPIRE", KEYS[1], ttl)
else
    redis.call("EXPIRE", KEYS[1], """ + str(ROOM_TTL_SECONDS) + """)
end

return {
    event,
    cjson.encode(room),
    tostring(players_joined)
}"""

@router.websocket(path='/rooms')
async def game_socket(websocket:WebSocket, token:str):
    payload = decode_jwt_token(token)
    if payload is None:
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Invalid token",
        )
        return
    player_id = payload["userid"]
    room_id = payload["room_id"]

    room_snapshot = await getRoomDetails(room_id)
    if not room_snapshot:
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Room not found",
        )
        return
    if player_id not in (room_snapshot.get("player1"), room_snapshot.get("player2")):
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Unauthorized",
        )
        return
    if room_snapshot.get("status") == "ENDED":
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Room has ended",
        )
        return

    already_joined = bool(room_snapshot.get(player_id))
    claimed_player = False
    if not already_joined:
        claimed_player = await claim_player_for_game(player_id)
        if not claimed_player:
            await websocket.close(
                code=status.WS_1008_POLICY_VIOLATION,
                reason="Player is already in a game",
            )
            return

    join_room_script = r.register_script(PLAYER_JOIN_LUA_SCRIPT)
    redis_key = f"coden:rooms:{room_id}"
    result = await join_room_script(
    keys=[redis_key],
    args=[
        player_id,
        MATCH_LENGTH,
        int(time.time())
    ]
    )
    
    event = result[0]
    if event in ("NOT_FOUND", "UNAUTHORIZED", "ENDED"):
        if claimed_player:
            await set_player_status(player_id, PLAYER_STATUS_IDLE)
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason=f"Cannot join room: {event}",
        )
        return

    room_data = json.loads(result[1])
    players_joined = int(result[2])
    
    if event == "FIRST_PLAYER_JOINED":
        await gm.connect(  
            player_id=player_id,
            room_id=room_id,
            websocket=websocket
        )
        gm.cancel_disconnect_timer(room_id, player_id)

        gm.start_room_listener(room_id)
        wait_seconds = CUSTOM_OPPONENT_WAIT if room_data.get("is_custom") else OPPONENT_WAIT
        await gm.notify_player(
            player_id=player_id,
            room_id=room_id,
            message={
                "type": "waiting",
                "room_id": room_id,
                "status": "WAITING",
                "player_id": player_id,
                "is_custom": bool(room_data.get("is_custom")),
                "opponent_wait_seconds": wait_seconds,
            },
        )

        asyncio.create_task(
        opponent_wait_timer(
            room_id=room_id,
            wait_seconds=wait_seconds
        )
        )

    elif event == "MATCH_STARTED":
        await gm.connect(
            player_id=player_id,
            room_id=room_id,
            websocket=websocket
        )
        gm.cancel_disconnect_timer(room_id, player_id)

        gm.start_room_listener(room_id)
        payload = await prepare_payload(room_id)
        await gm.notify_room(room_id, payload)
        gm.start_room_timer(room_id)

    elif event == "NO_CHANGE":
        await gm.connect(
            player_id=player_id,
            room_id=room_id,
            websocket=websocket
        )
        gm.cancel_disconnect_timer(room_id, player_id)

        payload = await prepare_payload(room_id)

        await gm.notify_player(
            player_id=player_id,
            room_id=room_id,
            message=payload
        )
    pong_event = asyncio.Event()
    left_gracefully = False

    async def handle_disconnect_timeout():
        await forfeit_room(
            room_id=room_id,
            forfeited_by=player_id,
            reason="DISCONNECT_TIMEOUT",
        )
        await gm.stop_room_timer(room_id)

    heartbeat_task = asyncio.create_task(
        coro=heartbeat(websocket, pong_event)
    )

    try:
        while True:
            message = await websocket.receive_json()

            message_type = message.get("type")

            if message_type == "submit":
                result = await judge_submission(
                    player_id=player_id,
                    room_id=room_id,
                    problem_id=message["problem_id"],
                    language=message["language"],
                    code=message["code"]
                )
                if not result.get("success"):
                    await gm.notify_player(
                        player_id=player_id,
                        room_id=room_id,
                        message={
                            "type": "submit_error",
                            **result,
                        },
                    )
            elif message_type == "run":
                result = await run_sample_code(
                    player_id=player_id,
                    room_id=room_id,
                    problem_id=message["problem_id"],
                    language=message["language"],
                    code=message["code"],
                )
                await gm.notify_player(
                    player_id=player_id,
                    room_id=room_id,
                    message={
                        "type": "run_result" if result.get("success") else "run_error",
                        **result,
                    },
                )
            elif message_type == "chat":
                chat_text = message.get("message", "")
                saved = await save_and_publish_chat(
                    room_id=room_id,
                    sender_id=player_id,
                    message=chat_text,
                )
                if saved is None:
                    await gm.notify_player(
                        player_id=player_id,
                        room_id=room_id,
                        message={
                            "type": "chat_error",
                            "error": "Message cannot be empty or room not found",
                        },
                    )
            elif message_type in ("leave", "forfeit"):
                left_gracefully = True
                gm.cancel_room_disconnect_timers(room_id)
                await forfeit_room(
                    room_id=room_id,
                    forfeited_by=player_id,
                    reason="PLAYER_LEFT",
                )
                await gm.stop_room_timer(room_id)
                await gm.notify_player(
                    player_id=player_id,
                    room_id=room_id,
                    message={"type": "leave_ack", "room_id": room_id},
                )
                break
            elif message_type == "pong":
                pong_event.set()

    except WebSocketDisconnect:
        pass

    finally:
        heartbeat_task.cancel()
        actually_disconnected = gm.disconnect(player_id=player_id, room_id=room_id, websocket=websocket)
        if actually_disconnected and not left_gracefully:
            gm.start_disconnect_timer(
                room_id=room_id,
                player_id=player_id,
                delay=RECONNECT_GRACE_SECONDS,
                on_expire=handle_disconnect_timeout,
            )



    



