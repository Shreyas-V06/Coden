import json
import time
from utils.general import generate_room_id
from utils.problem import get_problems_by_difficulty
from core.redis import redis_client as r, ROOM_TTL_SECONDS

metadata_key = "coden:queue:metadata"
queue_key = "coden:queue"
rooms_key_prefix = "coden:rooms"

ROOM_STATUS_EMPTY = "EMPTY"
ROOM_STATUS_WAITING = "WAITING"
ROOM_STATUS_LIVE = "LIVE"
ROOM_STATUS_COMPLETED = "COMPLETED"

#MATCHAMKING QUEUE
async def addPlayer(player_id:str,player_score:float):
    timestamp = int(time.time())
    player_metadata = {player_id:timestamp}
    async with await r.pipeline(transaction=True) as pipe:
        pipe.zadd(name=metadata_key, mapping=player_metadata)
        pipe.zadd(name=queue_key, mapping={player_id: player_score})
        await pipe.execute()

async def removePlayer(player_id:str):
    async with await  r.pipeline(transaction=True) as pipe:
        pipe.zrem(queue_key,player_id)
        pipe.zrem(metadata_key,player_id)
        await pipe.execute()

async def clearMatchmakingQueue():
    await r.delete(queue_key, metadata_key)

#ROOM MANAGEMENT 
async def createRoom(
    player1_id: str,
    player2_id: str | None = None,
    is_custom: bool = False,
) -> dict:
 
    room_id = generate_room_id()
    problem_ids = await get_problems_by_difficulty()

    difficulties = ["easy", "medium", "hard", "expert"]
    problems = []
    for i in range(len(difficulties)):
        prob = {
            "problem_id": problem_ids[i],
            "difficulty": difficulties[i],
            player1_id: False,
        }
        if player2_id:
            prob[player2_id] = False
        problems.append(prob)

    scores = {player1_id: 0}
    room_data = {
        "room_id": room_id,
        "status": ROOM_STATUS_EMPTY,
        "is_custom": is_custom,
        "player1": player1_id,
        "player2": player2_id,
        player1_id: False,
        "ends_at": 0,          
        "scores": scores,
        "problems": problems,
        "messages": [],
    }
    if player2_id:
        room_data[player2_id] = False
        scores[player2_id] = 0


    redis_key = f"{rooms_key_prefix}:{room_id}"
    await r.set(redis_key, json.dumps(room_data), ex=ROOM_TTL_SECONDS)


    return {
        "room_id": room_id,
        "player1_id": player1_id,
        "player2_id": player2_id,
        "is_custom": is_custom,
    }


JOIN_CUSTOM_ROOM_SCRIPT = """
local room_key = KEYS[1]
local player_id = ARGV[1]

local raw = redis.call("GET", room_key)
if not raw then
    return {"NOT_FOUND"}
end

local room = cjson.decode(raw)

if not room["is_custom"] then
    return {"NOT_CUSTOM"}
end

if room["status"] == "ENDED" then
    return {"ENDED"}
end

if room["player1"] == player_id then
    return {"OK", cjson.encode(room)}
end

if room["player2"] and room["player2"] ~= cjson.null and room["player2"] ~= "" then
    if room["player2"] == player_id then
        return {"OK", cjson.encode(room)}
    end
    return {"ROOM_FULL"}
end

room["player2"] = player_id
room[player_id] = false
if not room["scores"] then
    room["scores"] = {}
end
room["scores"][player_id] = 0

if room["problems"] then
    for _, problem in ipairs(room["problems"]) do
        problem[player_id] = false
    end
end

local ttl = redis.call("TTL", room_key)
redis.call("SET", room_key, cjson.encode(room))
if ttl > 0 then
    redis.call("EXPIRE", room_key, ttl)
else
    redis.call("EXPIRE", room_key, """ + str(ROOM_TTL_SECONDS) + """)
end
return {"OK", cjson.encode(room)}
"""

join_custom_room_script = r.register_script(JOIN_CUSTOM_ROOM_SCRIPT)


async def assignCustomRoomPlayer2(room_id: str, player_id: str) -> str:
    redis_key = f"{rooms_key_prefix}:{room_id}"
    result = await join_custom_room_script(keys=[redis_key], args=[player_id])
    return result[0]

async def getRoomDetails(room_id : str):
    redis_key = f"{rooms_key_prefix}:{room_id}"
    data = await r.get(redis_key)
    if data is None:
        return None
    room_data = json.loads(data)
    return room_data

async def updateRoomDetails(room_id:str,updates:dict):
    redis_key = f"{rooms_key_prefix}:{room_id}"
    data = await r.get(redis_key)
    if data is None:
        return
    room_data = json.loads(data)
    room_data.update(updates)
    ttl = await r.ttl(redis_key)
    await r.set(redis_key, json.dumps(room_data), ex=ttl if ttl > 0 else ROOM_TTL_SECONDS)


async def deleteRoom(room_id: str):
    redis_key = f"{rooms_key_prefix}:{room_id}"
    await r.delete(redis_key)
    