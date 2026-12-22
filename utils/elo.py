from typing import Optional
from core.database import get_db


def calculate_elo(
    rating1: float,
    rating2: float,
    actual_score1: float,
    k_factor: int = 32,
) -> tuple[float, float, float, float]:
    """Compute updated Elo ratings and deltas for two players.

    actual_score1: 1.0 if player 1 won, 0.0 if player 2 won, 0.5 for a draw.
    Returns (new_rating1, new_rating2, delta1, delta2).
    """
    expected1 = 1.0 / (1.0 + 10.0 ** ((rating2 - rating1) / 400.0))
    expected2 = 1.0 - expected1
    actual_score2 = 1.0 - actual_score1

    delta1 = round(k_factor * (actual_score1 - expected1), 2)
    delta2 = round(k_factor * (actual_score2 - expected2), 2)

    new_rating1 = round(rating1 + delta1, 2)
    new_rating2 = round(rating2 + delta2, 2)

    return new_rating1, new_rating2, delta1, delta2


async def update_elo_for_room(
    room_data: dict,
    winner_id: Optional[str] = None,
    k_factor: int = 32,
) -> Optional[dict]:
    """Calculate and persist Elo updates in MongoDB for a completed match."""
    player1_id = room_data.get("player1")
    player2_id = room_data.get("player2")
    if not player1_id or not player2_id:
        return None

    scores = room_data.get("scores", {})
    p1_match_score = float(scores.get(player1_id, 0))
    p2_match_score = float(scores.get(player2_id, 0))

    if winner_id == player1_id:
        actual1 = 1.0
        resolved_winner = player1_id
    elif winner_id == player2_id:
        actual1 = 0.0
        resolved_winner = player2_id
    elif p1_match_score > p2_match_score:
        actual1 = 1.0
        resolved_winner = player1_id
    elif p2_match_score > p1_match_score:
        actual1 = 0.0
        resolved_winner = player2_id
    else:
        actual1 = 0.5
        resolved_winner = None

    db = get_db()
    p1_doc = await db["users"].find_one({"user_id": player1_id}, {"_id": 0, "score": 1})
    p2_doc = await db["users"].find_one({"user_id": player2_id}, {"_id": 0, "score": 1})

    r1 = float(p1_doc.get("score", 0.0)) if p1_doc else 0.0
    r2 = float(p2_doc.get("score", 0.0)) if p2_doc else 0.0

    new_r1, new_r2, delta1, delta2 = calculate_elo(r1, r2, actual1, k_factor=k_factor)

    await db["users"].update_one({"user_id": player1_id}, {"$set": {"score": new_r1}})
    await db["users"].update_one({"user_id": player2_id}, {"$set": {"score": new_r2}})

    return {
        "winner": resolved_winner,
        "scores": {
            player1_id: p1_match_score,
            player2_id: p2_match_score,
        },
        "elo": {
            player1_id: {"old": r1, "new": new_r1, "delta": delta1},
            player2_id: {"old": r2, "new": new_r2, "delta": delta2},
        },
    }
