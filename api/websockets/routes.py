import asyncio
import json
import time
from fastapi import WebSocket, APIRouter, status
from api.websockets.managers import manager
from api.websockets.managers import game_manager as gm
from utils.general import decode_jwt_token , prepare_payload
from utils.rooms import opponent_wait_timer
from utils.redis_apis import (
    addPlayer,
    removePlayer,
    getRoomDetails,
    r as redis_client,
)
import redis.asyncio as redis

r = redis.Redis(host='localhost', port=6379, decode_responses=True)
router = APIRouter()

HEARTBEAT_INTERVAL: float = 50.0
HEARTBEAT_TIMEOUT: float  = 50.0
OPPONENT_WAIT: float = 45.0  

MATCH_LENGTH = 605


async def heartbeat():
    while True:
        await asyncio.sleep(delay=HEARTBEAT_INTERVAL)
        pong_event.clear()
        try:
            await websocket.send_json(data={"type": "ping"})
            await asyncio.wait_for(fut=pong_event.wait(), timeout=HEARTBEAT_TIMEOUT)
        except asyncio.TimeoutError:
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
    await manager.connect(player_id=player_id, websocket=websocket)
    pong_event = asyncio.Event()

    heartbeat_task = asyncio.create_task(coro=heartbeat())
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

if room[room.player1] then
    players_joined = players_joined + 1
end

if room[room.player2] then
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

redis.call("SET", KEYS[1], cjson.encode(room))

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
    room_data = json.loads(result[1])
    players_joined = int(result[2])
    
    if event == "FIRST_PLAYER_JOINED":
        await gm.connect(  
            player_id=player_id,
            room_id=room_id,
            websocket=websocket
        )

        gm.start_room_listener(room_id)

        asyncio.create_task(
        opponent_wait_timer(
            room_id=room_id,
            wait_seconds=OPPONENT_WAIT
        )
        )

    elif event == "MATCH_STARTED":
        await gm.connect(
            player_id=player_id,
            room_id=room_id,
            websocket=websocket
        )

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

        payload = await prepare_payload(room_id)

        await gm.notify_player(
            player_id=player_id,
            room_id=room_id,
            message=payload
        )
    try:
        while True:
            message = await websocket.receive_json()

            message_type = message.get("type")

            if message_type == "submit":
                print("SUBMIT HANDLED")
            elif message_type == "chat":
                print("CHAT HANDLED")
            elif message_type == "pong":
                print("PONG HANDLED")

    except WebSocketDisconnect:
        pass

    finally:
        manager.disconnect(player_id, websocket)



    



