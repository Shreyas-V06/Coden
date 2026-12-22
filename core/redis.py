import os
from dotenv import load_dotenv
import redis.asyncio as redis

load_dotenv()

REDIS_URL = os.getenv("REDIS_URL") or os.getenv("REDIS_URI") or "redis://localhost:6379"
ROOM_TTL_SECONDS = int(os.getenv("ROOM_TTL_SECONDS", "7200"))  # 2 hours fallback
ENDED_ROOM_TTL_SECONDS = int(os.getenv("ENDED_ROOM_TTL_SECONDS", "300"))  # 5 min safety net


def create_redis_client() -> redis.Redis:
    return redis.from_url(
        REDIS_URL,
        decode_responses=True,
        socket_timeout=None,
        socket_connect_timeout=10,
        socket_keepalive=True,
        health_check_interval=30,
    )


redis_client = create_redis_client()
