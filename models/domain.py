from pydantic import BaseModel, EmailStr
from typing import List, Literal, Optional

class User(BaseModel):
    username: str
    email: EmailStr
    user_id: str
    score: float
    current_status: Literal["idle", "in_game"] = "idle"
    admin: bool = False

class Problem(BaseModel):
    problem_id: Optional[str] = None
    problem_statement: str
    difficulty: Literal["easy", "medium", "hard", "expert"]
    testcase_input: List[str]
    testcase_output: List[str]
    sample_input: List[str] = []
    sample_output: List[str] = []
    weight: float




    


