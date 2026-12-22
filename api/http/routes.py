from fastapi import APIRouter, HTTPException, Header, status
from pydantic import BaseModel, EmailStr
from typing import Optional, List
import bcrypt
from core.database import get_db, PLAYER_STATUS_IDLE, get_player_status
from models.domain import User, Problem
from utils.general import generate_user_id,generate_problem_id,generate_jwt_token,decode_jwt_token
from utils.redis_apis import createRoom, assignCustomRoomPlayer2


router = APIRouter(prefix="/api", tags=["HTTP"])



class RegisterRequest(BaseModel):
    username: str
    email: EmailStr
    password: str


class LoginRequest(BaseModel):
    username: str
    password: str


class ProblemRequest(BaseModel):
    problem_statement: str
    difficulty: str
    testcase_input: List[str]
    testcase_output: List[str]
    sample_input: List[str] = []
    sample_output: List[str] = []
    weight: float


class EditProblemRequest(BaseModel):
    problem_statement: Optional[str] = None
    difficulty: Optional[str] = None
    testcase_input: Optional[List[str]] = None
    testcase_output: Optional[List[str]] = None
    sample_input: Optional[List[str]] = None
    sample_output: Optional[List[str]] = None
    weight: Optional[float] = None


@router.post("/register", status_code=status.HTTP_201_CREATED)
async def register_user(body: RegisterRequest):
    db = get_db()

    if await db["users"].find_one({"username": body.username}):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Username already taken.",
        )
    if await db["users"].find_one({"email": body.email}):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Email already registered.",
        )

    user_id = generate_user_id()

    user = User(
        username=body.username,
        email=body.email,
        user_id=user_id,
        score=0.0,
    )

    hashed_pw = bcrypt.hashpw(body.password.encode(), bcrypt.gensalt()).decode()

    doc = user.model_dump()
    doc["password"] = hashed_pw

    await db["users"].insert_one(doc)

    return {
        "success": True,
        "response": "User registered successfully.",
        "user_id": user_id,
    }



@router.post("/login", status_code=status.HTTP_200_OK)
async def login(body: LoginRequest):

    db = get_db()

    user_doc = await db["users"].find_one({"username": body.username})

    if not user_doc:
        return {
            "success": False,
            "response": "Username not found.",
        }

    stored_hash: str = user_doc.get("password", "")
    if not bcrypt.checkpw(body.password.encode(), stored_hash.encode()):
        return {
            "success": False,
            "response": "Incorrect password.",
        }

    payload = {
        "username": user_doc["username"],
        "userid": user_doc["user_id"],
        "score": user_doc.get("score", 0.0),
        "admin": bool(user_doc.get("admin", False)),
    }

    token = generate_jwt_token(payload, expires_in_hours=30)

    return {
        "success": True,
        "response": "Logged In",
        "token": token,
        "admin": bool(user_doc.get("admin", False)),
    }


@router.post("/admin/login", status_code=status.HTTP_200_OK)
async def admin_login(body: LoginRequest):
    db = get_db()

    user_doc = await db["users"].find_one({"username": body.username})
    if not user_doc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Username not found.",
        )

    stored_hash: str = user_doc.get("password", "")
    if not bcrypt.checkpw(body.password.encode(), stored_hash.encode()):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect password.",
        )

    if not user_doc.get("admin", False):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access required.",
        )

    payload = {
        "username": user_doc["username"],
        "userid": user_doc["user_id"],
        "score": user_doc.get("score", 0.0),
        "admin": True,
    }
    token = generate_jwt_token(payload, expires_in_hours=30)

    return {
        "success": True,
        "response": "Admin logged in",
        "token": token,
        "admin": True,
    }


async def _require_admin(authorization: Optional[str]) -> str:
    user_id = _extract_auth_user_id(authorization)
    db = get_db()
    user_doc = await db["users"].find_one({"user_id": user_id}, {"_id": 0, "admin": 1})
    if not user_doc or not user_doc.get("admin", False):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access required.",
        )
    return user_id


@router.get("/problems", status_code=status.HTTP_200_OK)
async def list_problems(authorization: Optional[str] = Header(default=None)):
    await _require_admin(authorization)
    db = get_db()
    docs = await db["problems"].find({}, {"_id": 0}).to_list(length=500)
    return {
        "success": True,
        "problems": docs,
    }


@router.post("/problems", status_code=status.HTTP_201_CREATED)
async def add_problem(body: ProblemRequest, authorization: Optional[str] = Header(default=None)):
    await _require_admin(authorization)

    db = get_db()

    problem_id = generate_problem_id()

    problem = Problem(
        problem_id=problem_id,
        problem_statement=body.problem_statement,
        difficulty=body.difficulty,
        testcase_input=body.testcase_input,
        testcase_output=body.testcase_output,
        sample_input=body.sample_input,
        sample_output=body.sample_output,
        weight=body.weight,
    )

    doc = problem.model_dump()
    await db["problems"].insert_one(doc)

    return {
        "success": True,
        "response": "Problem added successfully.",
        "problem_id": problem_id,
    }



@router.patch("/problems/{problem_id}", status_code=status.HTTP_200_OK)
async def edit_problem(problem_id: str, body: EditProblemRequest, authorization: Optional[str] = Header(default=None)):
    await _require_admin(authorization)

    db = get_db()

    existing = await db["problems"].find_one({"problem_id": problem_id})
    if not existing:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Problem with id '{problem_id}' not found.",
        )

    updates = body.model_dump(exclude_none=True)
    if not updates:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No fields provided for update.",
        )

    await db["problems"].update_one(
        {"problem_id": problem_id},
        {"$set": updates},
    )

    return {
        "success": True,
        "response": f"Problem '{problem_id}' updated successfully.",
    }



@router.delete("/problems/{problem_id}", status_code=status.HTTP_200_OK)
async def delete_problem(problem_id: str, authorization: Optional[str] = Header(default=None)):
    await _require_admin(authorization)
    db = get_db()

    result = await db["problems"].delete_one({"problem_id": problem_id})

    if result.deleted_count == 0:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Problem with id '{problem_id}' not found.",
        )

    return {
        "success": True,
        "response": f"Problem '{problem_id}' deleted successfully.",
    }




@router.get("/problems/{problem_id}", status_code=status.HTTP_200_OK)
async def get_problem(problem_id: str):
    
    db = get_db()

    doc = await db["problems"].find_one(
        {"problem_id": problem_id},
        {"_id": 0},
    )

    if not doc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Problem with id '{problem_id}' not found.",
        )

    return {
        "success": True,
        "problem": doc,
    }


def _extract_auth_user_id(authorization: Optional[str]) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid Authorization header.",
        )
    token = authorization.split(" ", 1)[1].strip()
    payload = decode_jwt_token(token)
    if not payload or "userid" not in payload:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token.",
        )
    return payload["userid"]


@router.post("/rooms/custom", status_code=status.HTTP_201_CREATED)
async def create_custom_room(authorization: Optional[str] = Header(default=None)):
    player_id = _extract_auth_user_id(authorization)
    player_status = await get_player_status(player_id)
    if player_status is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found.",
        )
    if player_status != PLAYER_STATUS_IDLE:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Player is already in a game.",
        )

    room_details = await createRoom(player1_id=player_id, player2_id=None, is_custom=True)
    room_token = generate_jwt_token({"room_id": room_details["room_id"], "userid": player_id})

    return {
        "success": True,
        "room_id": room_details["room_id"],
        "token": room_token,
        "is_custom": True,
        "opponent_wait_seconds": 1800,
    }


@router.post("/rooms/custom/{room_id}/join", status_code=status.HTTP_200_OK)
async def join_custom_room(room_id: str, authorization: Optional[str] = Header(default=None)):
    player_id = _extract_auth_user_id(authorization)
    player_status = await get_player_status(player_id)
    if player_status is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found.",
        )
    if player_status != PLAYER_STATUS_IDLE:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Player is already in a game.",
        )

    result = await assignCustomRoomPlayer2(room_id=room_id, player_id=player_id)
    if result == "NOT_FOUND":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Room not found.")
    if result == "NOT_CUSTOM":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Room is not a custom room.")
    if result == "ENDED":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Room has already ended.")
    if result == "ROOM_FULL":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Room is already full.")

    room_token = generate_jwt_token({"room_id": room_id, "userid": player_id})
    return {
        "success": True,
        "room_id": room_id,
        "token": room_token,
        "is_custom": True,
    }


@router.get("/profile", status_code=status.HTTP_200_OK)
async def get_my_profile(authorization: Optional[str] = Header(default=None)):
    user_id = _extract_auth_user_id(authorization)
    db = get_db()
    user_doc = await db["users"].find_one(
        {"user_id": user_id},
        {"_id": 0, "password": 0},
    )
    if not user_doc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found.",
        )
    return {
        "success": True,
        "profile": {
            "user_id": user_doc["user_id"],
            "username": user_doc["username"],
            "email": user_doc["email"],
            "score": user_doc.get("score", 0.0),
            "current_status": user_doc.get("current_status", PLAYER_STATUS_IDLE),
            "admin": bool(user_doc.get("admin", False)),
        },
    }


@router.get("/profile/{user_id}", status_code=status.HTTP_200_OK)
async def get_user_profile(user_id: str):
    db = get_db()
    user_doc = await db["users"].find_one(
        {"user_id": user_id},
        {"_id": 0, "password": 0, "email": 0},
    )
    if not user_doc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found.",
        )
    return {
        "success": True,
        "profile": {
            "user_id": user_doc["user_id"],
            "username": user_doc["username"],
            "score": user_doc.get("score", 0.0),
            "current_status": user_doc.get("current_status", PLAYER_STATUS_IDLE),
        },
    }
