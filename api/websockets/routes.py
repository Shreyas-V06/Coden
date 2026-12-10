import asyncio
import json
from fastapi import WebSocket, APIRouter, status
from api.websockets.managers import manager, game_manager
from utils.general import decode_jwt_token
from utils.redis import (
    addPlayer,
    removePlayer,
    r as redis_client,
)

router = APIRouter()

HEARTBEAT_INTERVAL: float = 50.0
HEARTBEAT_TIMEOUT: float  = 50.0
OPPONENT_WAIT_TIMEOUT: float = 45.0  # seconds player 1 waits for player 2

# per-room asyncio.Event: set when the 2nd player joins
_room_ready_events: dict[str, asyncio.Event] = {}

def _get_ready_event(room_id: str) -> asyncio.Event:
    if room_id not in _room_ready_events:
        _room_ready_events[room_id] = asyncio.Event()
    return _room_ready_events[room_id]

def _cleanup_ready_event(room_id: str):
    _room_ready_events.pop(room_id, None)


# Redis -> WebSocket bridge (one coroutine per active room)

async def listen_to_room(room_id: str, gm):
    """
    Subscribe to 'coden:room:<room_id>:events' and forward every message
    to all players connected to that room via the GameManager.
    Exits automatically when the room has no more local connections.
    """
    channel = f"coden:room:{room_id}:events"
    pubsub = redis_client.pubsub()
    await pubsub.subscribe(channel)
    try:
        async for message in pubsub.listen():
            if message["type"] != "message":
                continue
            if not gm.is_room_exists(room_id=room_id):
                break
            try:
                payload = json.loads(message["data"])
                await gm.notify_room(room_id=room_id, message=payload)
            except Exception as exc:
                print(f"[listen_to_room:{room_id}] error: {exc}")
    finally:
        await pubsub.unsubscribe(channel)
        await pubsub.aclose()


async def startRoom(room_id: str):
    """Publish a game_start event to the room channel so both clients receive it."""
    channel = f"coden:room:{room_id}:events"
    payload = json.dumps({"type": "game_start", "room_id": room_id})
    await redis_client.publish(channel=channel, message=payload)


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


