import os
from typing import Iterable, Optional
from motor.motor_asyncio import AsyncIOMotorClient

PLAYER_STATUS_IDLE = "idle"
PLAYER_STATUS_IN_GAME = "in_game"

class MongoDBManager:
    def __init__(self):
        self.client = None
        self.db = None
    
    #Connection Pooling 
    async def connect(self):
        self.client = AsyncIOMotorClient(
            host=os.getenv(key="MONGO_URI", default="mongodb://localhost:27017"),
            maxPoolSize=100,
            minPoolSize=10,
            serverSelectionTimeoutMS=5000
        )
        self.db = self.client[os.getenv(key="MONGO_DB_NAME", default="coden_game")]
        await self.db["users"].update_many(
            {"current_status": {"$exists": False}},
            {"$set": {"current_status": PLAYER_STATUS_IDLE}},
        )

    async def disconnect(self):
        if self.client:
            self.client.close()

db_manager = MongoDBManager()

def get_db():
    return db_manager.db


async def get_player_status(player_id: str) -> Optional[str]:
    db = get_db()
    user_doc = await db["users"].find_one(
        {"user_id": player_id},
        {"_id": 0, "current_status": 1},
    )
    if user_doc is None:
        return None
    return user_doc.get("current_status", PLAYER_STATUS_IDLE)


async def set_player_status(player_id: str, player_status: str) -> bool:
    db = get_db()
    result = await db["users"].update_one(
        {"user_id": player_id},
        {"$set": {"current_status": player_status}},
    )
    return result.matched_count == 1


async def set_players_status(player_ids: Iterable[str], player_status: str) -> None:
    ids = [pid for pid in player_ids if pid]
    if not ids:
        return
    db = get_db()
    await db["users"].update_many(
        {"user_id": {"$in": ids}},
        {"$set": {"current_status": player_status}},
    )


async def claim_player_for_game(player_id: str) -> bool:
    db = get_db()
    result = await db["users"].update_one(
        {
            "user_id": player_id,
            "current_status": {"$ne": PLAYER_STATUS_IN_GAME},
        },
        {"$set": {"current_status": PLAYER_STATUS_IN_GAME}},
    )
    return result.modified_count == 1