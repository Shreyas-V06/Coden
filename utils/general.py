import os
import datetime
import secrets
import jwt
from dotenv import load_dotenv
load_dotenv()
import redis.asyncio as redis
import json
from core.database import get_db

SECRET_KEY = os.getenv(key="SECRET_KEY")
ALGORITHM = os.getenv(key="ALGORITHM", default="HS256")

CHARACTER_SET = "abcdefghjkmnopqrstuvwxyz23456789"
UID_SHORT_LENGTH = 6
UID_LONG_LENGTH = 10

r = redis.Redis(host='localhost', port=6379, decode_responses=True)

async def _fetch_problem(problem_id: str):
    db = get_db()

    doc = await db["problems"].find_one(
        {"problem_id": problem_id},
        {"_id": 0},
    )

    return doc


async def _fetch_room(room_id:str):
    redis_key = f"coden:rooms:{room_id}"
    data = await r.get(redis_key)
    if data is None:
        return None
    room_data = json.loads(data)
    return room_data


def generate_room_id() -> str:
    return ""+"".join(secrets.choice(CHARACTER_SET) for _ in range(UID_SHORT_LENGTH))
def generate_user_id() -> str:
    return "cdnusr"+"".join(secrets.choice(CHARACTER_SET) for _ in range(UID_LONG_LENGTH))
def generate_problem_id() -> str:
    return "cdnprob"+"".join(secrets.choice(CHARACTER_SET) for _ in range(UID_SHORT_LENGTH))

def generate_jwt_token(payload:dict, expires_in_hours: int = 1) -> str:
    payload['exp']=datetime.datetime.utcnow() + datetime.timedelta(hours=expires_in_hours)
    token = jwt.encode(payload=payload, key=SECRET_KEY, algorithm=ALGORITHM)
    return token

def decode_jwt_token(token: str):
    try:
        return jwt.decode(jwt=token, key=SECRET_KEY, algorithms=[ALGORITHM])
    except jwt.PyJWTError:
        return None

async def prepare_payload(room_id: str):
    room_data = await _fetch_room(room_id=room_id)

    problems = []

    for problem in room_data["problems"]:
        problem_details = await _fetch_problem(
            problem_id=problem["problem_id"]
        )

        problems.append({
            "problem_id": problem["problem_id"],
            "problem_statement": problem_details["problem_statement"],
            "difficulty": problem_details["difficulty"]
        })

    payload = {
        **room_data,
        "problems": problems
    }

    return payload

    
