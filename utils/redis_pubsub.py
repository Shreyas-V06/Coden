import asyncio
import json
from api.websockets.managers import manager
from utils.redis_apis import createRoom
from utils.general import generate_jwt_token
from core.database import PLAYER_STATUS_IDLE, get_player_status
from core.redis import redis_client as r, create_redis_client

async def listen_to_matches():
    while True:
        sub = create_redis_client()
        pubsub = sub.pubsub()
        try:
            await pubsub.subscribe("coden:matches")
            async for message in pubsub.listen():
                if message["type"] != "message":
                    continue
                try:
                    raw_data = message["data"]
                    parsed_data = json.loads(s=raw_data)
                    player1_id = parsed_data["player1_id"]
                    player2_id = parsed_data["player2_id"]

                    p1_status = await get_player_status(player1_id)
                    p2_status = await get_player_status(player2_id)
                    if p1_status != PLAYER_STATUS_IDLE or p2_status != PLAYER_STATUS_IDLE:
                        continue

                    room_details = await createRoom(player1_id=player1_id, player2_id=player2_id)
                    print("Match Recieved")
                    await manager.notify(
                        player1_id=player1_id,
                        player2_id=player2_id,
                        room_id=room_details["room_id"],
                        player1_token=generate_jwt_token({"room_id":room_details["room_id"],"userid":player1_id}),
                        player2_token=generate_jwt_token({"room_id":room_details["room_id"],"userid":player2_id}),
                    )
                except Exception as exc:
                    print("listen_to_matches error:", exc)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            print(f"Match listener disconnected: {exc}. Reconnecting...")
            await asyncio.sleep(1)
        finally:
            try:
                await pubsub.unsubscribe("coden:matches")
            except Exception:
                pass
            try:
                await pubsub.aclose()
            except Exception:
                pass
            try:
                await sub.aclose()
            except Exception:
                pass

async def publish_match(matchup:dict):
    payload = json.dumps(obj=matchup)
    print("Match published : ",payload)
    await r.publish(channel="coden:matches", message=payload)

async def publish_room_event(room_id:str,payload:dict):
    event_payload = json.dumps(obj=payload)
    print("payload to ",room_id,": ", event_payload ,"\n")
    await r.publish(channel=f"coden:rooms:{room_id}", message=event_payload)


async def listen_to_room(room_id: str, manager):
    channel = f"coden:rooms:{room_id}"
    pubsub = r.pubsub()

    try:
        await pubsub.subscribe(channel)
        print(f"Listening to room: {room_id}")
        async for message in pubsub.listen():
            if message["type"] != "message":
                continue
            try:
                raw_data = message["data"]
                parsed_data = json.loads(s=raw_data)
                print(f"Room {room_id} received: {parsed_data}")

                await manager.notify_room(
                    room_id=room_id,
                    message=parsed_data
                )

            except Exception as exc:
                print(f"listen_to_room error ({room_id}):", exc)

    except asyncio.CancelledError:
        raise

    except Exception as exc:
        print(f"Room listener failed ({room_id}):", exc)

    finally:
        await pubsub.unsubscribe(channel)
        await pubsub.aclose()
        print(f"Stopped listening to room: {room_id}")