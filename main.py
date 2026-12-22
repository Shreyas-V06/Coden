import asyncio
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from workers.matchmaker import matchmaker  
from utils.redis_pubsub import listen_to_matches  
from api.websockets.routes import router as matchmaking_router
from api.http.routes import router as http_router
from utils.redis_apis import clearMatchmakingQueue
from core.database import db_manager

@asynccontextmanager
async def lifespan(app: FastAPI):
    await db_manager.connect()
    await clearMatchmakingQueue()
    worker_task = asyncio.create_task(coro=matchmaker())
    listener_task = asyncio.create_task(coro=listen_to_matches())
    yield  
    worker_task.cancel()
    listener_task.cancel()
    await db_manager.disconnect()

app = FastAPI(lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(router=matchmaking_router)
app.include_router(router=http_router)


@app.get("/health")
async def health():
    return {"status": "ok"}