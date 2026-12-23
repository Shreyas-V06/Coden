from fastapi import WebSocket, status
import asyncio
import json
from utils.rooms import room_timer
from core.redis import create_redis_client

class ConnectionManager:
    def __init__(self):
        self.active_connections: dict = {}

    async def connect(self, player_id: str, websocket: WebSocket):
        await websocket.accept()
        old_ws = self.active_connections.get(player_id)
        self.active_connections[player_id] = websocket

        if old_ws and old_ws != websocket:
            try:
                notification = {
                    "status": "error",
                    "message": "You have logged in from a different device",
                }
                await old_ws.send_json(data=notification)
                await old_ws.close(
                    code=status.WS_1008_POLICY_VIOLATION,
                    reason="You have logged in from a different device",
                )
            except Exception:
                pass

    def disconnect(self, player_id: str, websocket: WebSocket | None = None):
        if websocket is None or self.active_connections.get(player_id) == websocket:
            self.active_connections.pop(player_id, None)

    def has_active_connections(self, player_id: str) -> bool:
        return player_id in self.active_connections

    async def notify(
        self,
        player1_id: str,
        player2_id: str,
        room_id: str,
        player1_token: str,
        player2_token: str,
    ):
        ws1 = self.active_connections.get(player1_id)
        ws2 = self.active_connections.get(player2_id)

        notification_p1 = {
            "status": "success",
            "token": player1_token,
            "room_id": room_id,
        }

        notification_p2 = {
            "status": "success",
            "token": player2_token,
            "room_id": room_id,
        }

        if ws1:
            try:
                await ws1.send_json(data=notification_p1)
            except Exception:
                self.disconnect(player_id=player1_id, websocket=ws1)
        if ws2:
            try:
                await ws2.send_json(data=notification_p2)
            except Exception:
                self.disconnect(player_id=player2_id, websocket=ws2)

    async def broadcast(self, message: str):
        for connection in self.active_connections.values():
            try:
                await connection.send_text(data=message)
            except Exception:
                pass


manager = ConnectionManager()

async def _listen_to_room(room_id: str, manager):
    channel = f"coden:rooms:{room_id}"
    print(f"Listening to room: {room_id}")

    try:
        while True:
            r = create_redis_client()
            pubsub = r.pubsub()
            try:
                await pubsub.subscribe(channel)
                async for message in pubsub.listen():
                    if message["type"] != "message":
                        continue
                    try:
                        raw_data = message["data"]
                        parsed_data = json.loads(s=raw_data)
                        print(f"Room {room_id} received: {parsed_data}")

                        await manager.notify_room(
                            room_id=room_id,
                            message=parsed_data,
                        )
                        if parsed_data.get("type") in ("GAME_OVER", "OPPONENT_TIMEOUT"):
                            manager.cancel_room_disconnect_timers(room_id)
                            return
                    except Exception as exc:
                        print(f"listen_to_room error ({room_id}):", exc)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                print(f"Room listener disconnected ({room_id}): {exc}. Reconnecting...")
                if room_id not in manager.connections:
                    return
                await asyncio.sleep(1)
            finally:
                try:
                    await pubsub.unsubscribe(channel)
                except Exception:
                    pass
                try:
                    await pubsub.aclose()
                except Exception:
                    pass
                try:
                    await r.aclose()
                except Exception:
                    pass
    except asyncio.CancelledError:
        raise
    finally:
        print(f"Stopped listening to room: {room_id}")

class GameManager:
    def __init__(self):
        self.connections: dict[str, dict[str, WebSocket]] = {}
        self.room_listeners: dict[str, asyncio.Task] = {}
        self.room_timers: dict[str, asyncio.Task] = {}
        self.disconnect_timers: dict[tuple[str, str], asyncio.Task] = {}

    async def connect(self, player_id: str, room_id: str, websocket: WebSocket):
        await websocket.accept()
        if room_id not in self.connections:
            self.connections[room_id] = {}
        old_ws = self.connections[room_id].get(player_id)
        self.connections[room_id][player_id] = websocket

        if old_ws and old_ws != websocket:
            try:
                notification = {
                    "status": "error",
                    "message": "You have joined the game from a different connection",
                }
                await old_ws.send_json(data=notification)
                await old_ws.close(
                    code=status.WS_1008_POLICY_VIOLATION,
                    reason="You have joined the game from a different connection",
                )
            except Exception:
                pass
            

    def has_active_connection(self, room_id: str, player_id: str) -> bool:
        room = self.connections.get(room_id)
        return bool(room and player_id in room)

    def _cleanup_disconnect_timer(self, key: tuple[str, str], task: asyncio.Task):
        if self.disconnect_timers.get(key) is task:
            self.disconnect_timers.pop(key, None)

    def cancel_disconnect_timer(self, room_id: str, player_id: str):
        key = (room_id, player_id)
        task = self.disconnect_timers.pop(key, None)
        if task and not task.done():
            task.cancel()

    def cancel_room_disconnect_timers(self, room_id: str):
        keys = [k for k in list(self.disconnect_timers.keys()) if k[0] == room_id]
        for key in keys:
            task = self.disconnect_timers.pop(key, None)
            if task and not task.done():
                task.cancel()

    def start_disconnect_timer(self, room_id: str, player_id: str, delay: float, on_expire):
        self.cancel_disconnect_timer(room_id, player_id)
        key = (room_id, player_id)

        async def _runner():
            try:
                await asyncio.sleep(delay)
                if self.has_active_connection(room_id, player_id):
                    return
                await on_expire()
            except asyncio.CancelledError:
                raise

        task = asyncio.create_task(_runner())
        self.disconnect_timers[key] = task
        task.add_done_callback(lambda t: self._cleanup_disconnect_timer(key, t))

    def disconnect(self, player_id: str, room_id: str, websocket: WebSocket | None = None) -> bool:
        room = self.connections.get(room_id)
        if room is None:
            return False

        stored_ws = room.get(player_id)
        if stored_ws is None:
            return False

        if websocket is None or stored_ws == websocket:
            room.pop(player_id, None)
            if not room:
                self.connections.pop(room_id, None)
            return True
        return False

    async def notify_room(
        self,
        room_id: str,
        message:dict
    ):
       
        room = self.connections.get(room_id)
        if not room:
            return
    
        for pid, ws in list(room.items()):
            try:
                await ws.send_json(data=message)
            except Exception:
                self.disconnect(player_id=pid, room_id=room_id, websocket=ws)
            
    
    def _cleanup_room_timer(self, room_id: str, task: asyncio.Task):
        if self.room_timers.get(room_id) is task:
            self.room_timers.pop(room_id, None)

    def start_room_timer(self, room_id: str):
        task = self.room_timers.get(room_id)

        if task and not task.done():
            return

        task = asyncio.create_task(room_timer(room_id))
        self.room_timers[room_id] = task

        task.add_done_callback(
            lambda t: self._cleanup_room_timer(room_id, t)
        )

    async def stop_room_timer(self, room_id: str):
        task = self.room_timers.get(room_id)

        if task is None:
            return

        task.cancel()

        try:
            await task
        except asyncio.CancelledError:
            pass
    def _cleanup_room_listener(self, room_id: str, task: asyncio.Task):
        if self.room_listeners.get(room_id) is task:
            self.room_listeners.pop(room_id, None)

    def start_room_listener(self, room_id: str):
        task = self.room_listeners.get(room_id)
        if task and not task.done():
            return
        task = asyncio.create_task(_listen_to_room(room_id,self))
        self.room_listeners[room_id] = task

        task.add_done_callback(
            lambda t: self._cleanup_room_listener(room_id, t)
        )

    async def stop_room_listener(self, room_id: str):
        task = self.room_listeners.get(room_id)

        if task is None:
            return

        task.cancel()

        try:
            await task
        except asyncio.CancelledError:
            pass

    
    
    async def notify_player(self, player_id: str, room_id: str, message: dict):
     
        room = self.connections.get(room_id)
        if not room:
            return

        ws = room.get(player_id)
        if ws is None:
            return

        try:
            await ws.send_json(data=message)
        except Exception:
            self.disconnect(player_id=player_id, room_id=room_id, websocket=ws)

    async def close_connection(self, player_id: str, room_id: str):
        room = self.connections.get(room_id)
        if not room:
            return

        ws = room.get(player_id)
        if ws is None:
            return

        try:
            await ws.close(
                code=1000,
                reason="Connection closed"
            )
        except Exception:
            pass
        finally:
            self.disconnect(
                player_id=player_id,
                room_id=room_id,
                websocket=ws
            )
    async def close_room(self, room_id: str):
        room = self.connections.get(room_id)
        if not room:
            return

        for pid, ws in list(room.items()):
            try:
                await ws.close(
                    code=1000,
                    reason="Connection closed via room"
                )
            except Exception:
                pass
            finally:
                self.disconnect(
                    player_id=pid,
                    room_id=room_id,
                    websocket=ws
                )
game_manager = GameManager()