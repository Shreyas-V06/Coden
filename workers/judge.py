import os
from core.redis import redis_client as r, ROOM_TTL_SECONDS

MATCH_LENGTH = 10  # Minutes

SUBMISSION_PENALTY = int(
    os.getenv("SUBMISSION_PENALTY", "-100")
)

JUDGE_KEY = os.getenv("JUDGE_KEY")

JUDGE_URL = "https://api.onlinecompiler.io/api/run-tests/"

LANGUAGE_MAP = {
    "python": "python-3.14",
    "cpp": "g++-15",
    "c++": "g++-15",
    "c": "gcc-15",
    "java": "openjdk-25",
    "javascript": "nodejs-24",
}

PENALTY_VERDICTS = {
    "wrong_answer",
    "time_limit_exceeded",
    "memory_limit_exceeded",
    "output_limit_exceeded",
    "runtime_error",
    "compilation_error",
}

UPDATE_SCORE_SCRIPT = """
local room_key = KEYS[1]

local player_id = ARGV[1]
local problem_id = ARGV[2]
local points = tonumber(ARGV[3])
local solved = ARGV[4] == "true"
local submit_time = tonumber(ARGV[5])

local raw = redis.call("GET", room_key)

if not raw then
    return {-1, 0, 0}
end

local room = cjson.decode(raw)

-- Verify player membership
if room["player1"] ~= player_id and
   room["player2"] ~= player_id then
    return {-2, 0, 0}
end

-- Verify submission was received before the deadline
local ends_at = tonumber(room["ends_at"] or 0)

if submit_time > ends_at then
    return {-3, 0, 0}
end

-- Allow a submission received before the deadline
-- to finish judging even if the room has since ended.
local room_status = room["status"]

if room_status ~= "LIVE" then
    local ended_at = tonumber(room["ended_at"] or 0)

    if room_status ~= "ENDED" or ended_at < submit_time then
        return {-4, 0, 0}
    end
end

-- Find the problem in this room
local target_problem = nil

for _, problem in ipairs(room["problems"]) do
    if problem["problem_id"] == problem_id then
        target_problem = problem
        break
    end
end

if not target_problem then
    return {-5, 0, 0}
end

-- Prevent further submissions from affecting an already
-- solved problem.
if target_problem[player_id] == true then
    local current_score = tonumber(room["scores"][player_id] or 0)
    return {0, current_score, 0}
end

-- Update score
room["scores"][player_id] =
    tonumber(room["scores"][player_id] or 0) + points

-- Mark solved only for accepted submissions
if solved then
    target_problem[player_id] = true
end

local all_solved = 1
for _, problem in ipairs(room["problems"]) do
    if problem[player_id] ~= true then
        all_solved = 0
        break
    end
end

local ttl = redis.call("TTL", room_key)
redis.call("SET", room_key, cjson.encode(room))
if ttl > 0 then
    redis.call("EXPIRE", room_key, ttl)
else
    redis.call("EXPIRE", room_key, """ + str(ROOM_TTL_SECONDS) + """)
end

return {
    1,
    room["scores"][player_id],
    points,
    all_solved
}
"""

update_score_script = r.register_script(UPDATE_SCORE_SCRIPT)

import time
import json
import httpx

from core.database import get_db
from utils.redis_apis import r, rooms_key_prefix
from utils.rooms import finish_room_all_solved


async def judge_submission(
    player_id: str,
    room_id: str,
    problem_id: str,
    language: str,
    code: str
):

    # --------------------------------------------------
    # 1. Capture submission time immediately
    # --------------------------------------------------

    submit_time = time.time()

    # --------------------------------------------------
    # 2. Validate basic inputs
    # --------------------------------------------------

    if not all([player_id, room_id, problem_id, language, code]):
        return {
            "success": False,
            "error": "Missing submission fields"
        }

    if not JUDGE_KEY:
        return {
            "success": False,
            "error": "Judge API key not configured"
        }

    compiler = LANGUAGE_MAP.get(language.lower())

    if not compiler:
        return {
            "success": False,
            "error": "Unsupported language"
        }

    # --------------------------------------------------
    # 3. Fetch room details from Redis
    # --------------------------------------------------

    room_key = f"{rooms_key_prefix}:{room_id}"

    raw_room = await r.get(room_key)

    if not raw_room:
        return {
            "success": False,
            "error": "Room not found"
        }

    room = json.loads(raw_room)

    if room.get("status") != "LIVE":
        return {
            "success": False,
            "error": "Room is not live"
        }

    if player_id not in (
        room.get("player1"),
        room.get("player2")
    ):
        return {
            "success": False,
            "error": "Player not authorized"
        }

    # --------------------------------------------------
    # 4. Verify problem belongs to this room
    # --------------------------------------------------

    room_problem = next(
        (
            p for p in room.get("problems", [])
            if p.get("problem_id") == problem_id
        ),
        None
    )

    if not room_problem:
        return {
            "success": False,
            "error": "Problem not assigned to this room"
        }

    # --------------------------------------------------
    # 5. Verify submission deadline
    # --------------------------------------------------

    ends_at = float(room.get("ends_at", 0))

    if submit_time > ends_at:
        return {
            "success": False,
            "error": "Submission deadline exceeded"
        }

    # --------------------------------------------------
    # 6. Fetch problem and test cases from MongoDB
    # --------------------------------------------------

    db = get_db()

    problem = await db["problems"].find_one(
        {"problem_id": problem_id},
        {
            "_id": 0,
            "weight": 1,
            "testcase_input": 1,
            "testcase_output": 1
        }
    )

    if not problem:
        return {
            "success": False,
            "error": "Problem not found"
        }

    inputs = problem.get("testcase_input", [])
    outputs = problem.get("testcase_output", [])

    if not inputs or len(inputs) != len(outputs):
        return {
            "success": False,
            "error": "Invalid test cases"
        }

    weight = float(problem.get("weight", 0))

    # --------------------------------------------------
    # 7. Prepare hidden test cases for OnlineCompiler
    # --------------------------------------------------

    tests = [
        {
            "input": test_input,
            "expected_output": expected_output,
            "hidden": True
        }
        for test_input, expected_output in zip(inputs, outputs)
    ]

    request_body = {
        "compiler": compiler,
        "code": code,
        "tests": tests,
        "checker": "tokens",
        "scoring": "all_or_nothing",
        "time_limit": 3,
        "stop_on_failure": False
    }

    # --------------------------------------------------
    # 8. Execute code using OnlineCompiler
    # --------------------------------------------------

    try:
        async with httpx.AsyncClient(timeout=70.0) as client:

            response = await client.post(
                JUDGE_URL,
                headers={
                    "Authorization": JUDGE_KEY,
                    "Content-Type": "application/json"
                },
                json=request_body
            )

            response.raise_for_status()

            result = response.json()

    except (httpx.HTTPError, ValueError) as exc:

        # Infrastructure failure: do not penalize the player.

        event_payload = {
            "type": "submit",
            "player_id": player_id,
            "room_id": room_id,
            "problem_id": problem_id,
            "solved": False,
            "verdict": "judge_error",
            "score_awarded": 0,
            "current_score": None
        }

        await r.publish(
            channel=f"coden:rooms:{room_id}",
            message=json.dumps(event_payload)
        )

        return {
            "success": False,
            "error": "Judge service failed",
            "details": str(exc)
        }

    # --------------------------------------------------
    # 9. Calculate score
    # --------------------------------------------------

    verdict = result.get("verdict", "internal_error")

    solved = verdict == "accepted"

    score_awarded = 0

    if solved:

        # MATCH_LENGTH is in minutes.
        # ends_at and submit_time are Unix timestamps in seconds.

        minutes_elapsed = MATCH_LENGTH - (
            (ends_at - submit_time) / 60
        )

        # Safety clamp
        minutes_elapsed = max(
            0,
            min(MATCH_LENGTH, minutes_elapsed)
        )

        score_awarded = round(
            weight * 500 + minutes_elapsed * 100,
            2
        )

    elif verdict in PENALTY_VERDICTS:

        score_awarded = SUBMISSION_PENALTY

    # Internal/unknown judge errors receive no penalty.

    # --------------------------------------------------
    # 10. Atomically update Redis score
    # --------------------------------------------------

    score_result = await update_score_script(
        keys=[room_key],
        args=[
            player_id,
            problem_id,
            score_awarded,
            str(solved).lower(),
            submit_time
        ]
    )

    update_status = int(score_result[0])
    current_score = float(score_result[1])
    actual_score_awarded = float(score_result[2])
    all_solved = len(score_result) >= 4 and int(score_result[3]) == 1

    if update_status != 1:

        return {
            "success": False,
            "error": "Could not update score",
            "reason_code": update_status
        }

    # --------------------------------------------------
    # 11. Publish submission event through Redis Pub/Sub
    # --------------------------------------------------

    event_payload = {
        "type": "submit",
        "player_id": player_id,
        "room_id": room_id,
        "problem_id": problem_id,
        "solved": solved,
        "verdict": verdict,
        "score_awarded": actual_score_awarded,
        "current_score": current_score
    }

    await r.publish(
        channel=f"coden:rooms:{room_id}",
        message=json.dumps(event_payload)
    )

    if solved and all_solved:
        await finish_room_all_solved(room_id=room_id, winner_id=player_id)

    # --------------------------------------------------
    # 12. Return result
    # --------------------------------------------------

    return {
        "success": True,
        "result": event_payload
    }


async def run_sample_code(
    player_id: str,
    room_id: str,
    problem_id: str,
    language: str,
    code: str,
):
    """Execute code against sample testcases only (no score update or penalty)."""
    if not all([player_id, room_id, problem_id, language, code]):
        return {"success": False, "error": "Missing run fields"}

    if not JUDGE_KEY:
        return {"success": False, "error": "Judge API key not configured"}

    compiler = LANGUAGE_MAP.get(language.lower())
    if not compiler:
        return {"success": False, "error": "Unsupported language"}

    room_key = f"{rooms_key_prefix}:{room_id}"
    raw_room = await r.get(room_key)
    if not raw_room:
        return {"success": False, "error": "Room not found"}

    room = json.loads(raw_room)
    if player_id not in (room.get("player1"), room.get("player2")):
        return {"success": False, "error": "Player not authorized"}

    room_problem = next(
        (p for p in room.get("problems", []) if p.get("problem_id") == problem_id),
        None,
    )
    if not room_problem:
        return {"success": False, "error": "Problem not assigned to this room"}

    db = get_db()
    problem = await db["problems"].find_one(
        {"problem_id": problem_id},
        {
            "_id": 0,
            "sample_input": 1,
            "sample_output": 1,
            "testcase_input": 1,
            "testcase_output": 1,
        },
    )
    if not problem:
        return {"success": False, "error": "Problem not found"}

    sample_inputs = problem.get("sample_input") or []
    sample_outputs = problem.get("sample_output") or []

    if sample_inputs and len(sample_inputs) == len(sample_outputs):
        inputs = sample_inputs
        outputs = sample_outputs
    else:
        tc_in = problem.get("testcase_input") or []
        tc_out = problem.get("testcase_output") or []
        if not tc_in or len(tc_in) != len(tc_out):
            return {"success": False, "error": "No valid sample test cases available"}
        inputs = tc_in[:2]
        outputs = tc_out[:2]

    tests = [
        {
            "input": test_input,
            "expected_output": expected_output,
            "hidden": False,
        }
        for test_input, expected_output in zip(inputs, outputs)
    ]

    request_body = {
        "compiler": compiler,
        "code": code,
        "tests": tests,
        "checker": "tokens",
        "scoring": "all_or_nothing",
        "time_limit": 3,
        "stop_on_failure": False,
    }

    try:
        async with httpx.AsyncClient(timeout=70.0) as client:
            response = await client.post(
                JUDGE_URL,
                headers={
                    "Authorization": JUDGE_KEY,
                    "Content-Type": "application/json",
                },
                json=request_body,
            )
            response.raise_for_status()
            result = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        return {
            "success": False,
            "error": "Judge service failed",
            "details": str(exc),
        }

    return {
        "success": True,
        "problem_id": problem_id,
        "verdict": result.get("verdict", "unknown"),
        "results": result,
    }
