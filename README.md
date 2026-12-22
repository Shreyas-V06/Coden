<div align="center">
  <img src="assets/logo.jpg" alt="CODEN Logo" width="220" />

  <h1>CODEN</h1>
  <p><strong>Real-Time 1v1 Competitive Coding Arena — A Distributed, Event-Driven System</strong></p>

  <p>
    <img src="https://img.shields.io/badge/Python-3.11+-3776AB?logo=python&logoColor=white" alt="Python" />
    <img src="https://img.shields.io/badge/FastAPI-Async%20Gateway-009688?logo=fastapi&logoColor=white" alt="FastAPI" />
    <img src="https://img.shields.io/badge/Redis-Lua%20%2B%20Pub%2FSub-DC382D?logo=redis&logoColor=white" alt="Redis" />
    <img src="https://img.shields.io/badge/MongoDB-Atlas%20%2F%20Motor-47A248?logo=mongodb&logoColor=white" alt="MongoDB" />
    <img src="https://img.shields.io/badge/WebSockets-Full%20Duplex-000000" alt="WebSockets" />
    <img src="https://img.shields.io/badge/Three.js-Interactive%203D-000000?logo=three.js&logoColor=white" alt="Three.js" />
  </p>
</div>

---

## Live Demo

**Try it live:** [https://coden.shreyasvakkiyel.me](https://coden.shreyasvakkiyel.me)

> **Note:** The backend is currently deployed on a **free-tier single server instance on Render**, which spins down after periods of inactivity. You may experience **cold-start delays (30–60s)**, occasional WebSocket reconnects, or minor glitches when waking the server up.

---

## Overview

**CODEN** is a real-time, head-to-head competitive programming platform built as an **event-driven distributed system**. Two players enter a ranked matchmaking queue (or join a custom room via invite code), receive an identical set of four problems (`easy`, `medium`, `hard`, `expert`), write and execute code against sample and hidden test suites in a sandboxed remote judge, chat in real time, and compete for **Elo rating**.

Rather than relying on in-process locks or fragile read-modify-write database calls, CODEN separates **ephemeral hot state** (Redis + Lua atomic scripts + Pub/Sub event bus), **durable cold state** (MongoDB via Motor), **stateless execution** (remote OnlineCompiler judge API), and **full-duplex client transport** (FastAPI WebSockets).

---

## Table of Contents

1. [Distributed Systems Design Principles](#distributed-systems-design-principles)
2. [High-Level Architecture](#high-level-architecture)
3. [Subsystem Deep Dives](#subsystem-deep-dives)
   - [Matchmaking Engine & Pub/Sub Handshake](#1-matchmaking-engine--pubsub-handshake)
   - [Room Lifecycle & Finite State Machine](#2-room-lifecycle--finite-state-machine)
   - [Atomic State Coordination (Redis Lua Scripts)](#3-atomic-state-coordination-redis-lua-scripts)
   - [Remote Code Execution & Judging Pipeline](#4-remote-code-execution--judging-pipeline)
   - [Real-Time Chat & Event Fan-Out](#5-real-time-chat--event-fan-out)
   - [Fault Tolerance, Heartbeats & Self-Healing Listeners](#6-fault-tolerance-heartbeats--self-healing-listeners)
   - [Elo Rating Service & Dual-Store Persistence](#7-elo-rating-service--dual-store-persistence)
   - [Frontend Client Architecture](#8-frontend-client-architecture)
4. [API & WebSocket Protocol Reference](#api--websocket-protocol-reference)
5. [Data & Memory Management (TTL + Active Reclamation)](#data--memory-management-ttl--active-reclamation)
6. [Repository Structure](#repository-structure)
7. [Environment Variables](#environment-variables)
8. [Local Development](#local-development)
9. [Deployment (Render.com)](#deployment-rendercom)
10. [Horizontal Scaling Notes](#horizontal-scaling-notes)

---

## Distributed Systems Design Principles

| Principle | How CODEN Implements It |
| --- | --- |
| **Linearizable State Transitions** | Every critical mutation (joining a room, claiming a custom room slot, appending chat, updating scores, ending/forfeiting a room) executes inside a single-threaded **Redis Lua script**, eliminating race conditions and lost updates without distributed mutexes. |
| **Event-Driven Decoupling** | Matchmaking, judging, chat, timers, and forfeits never touch WebSocket objects directly. Producers publish structured JSON events to **Redis Pub/Sub channels** (`coden:matches`, `coden:rooms:{room_id}`), and dedicated listeners fan them out to connected clients. |
| **Tiered Storage (Hot vs. Cold)** | Active rooms, matchmaking sorted sets, scores, and ephemeral chat live in **Redis** for sub-millisecond access with strict TTL bounds. Users, Elo ratings, and problem definitions live durably in **MongoDB**. |
| **Isolated Untrusted Execution** | User-submitted code (`Python`, `C++`, `C`, `Java`, `JavaScript`) is never run on the application server; it is dispatched asynchronously via `httpx` to an external sandboxed runner (`OnlineCompiler`). |
| **Self-Healing Transport** | Pub/Sub listeners explicitly disable idle socket timeouts (`socket_timeout=None` for `redis-py 8.x`), enable TCP keepalives + 30s health checks, and run inside **auto-reconnect loops** to survive cloud proxy drops (`Connection closed by server.`). |
| **Liveness & Failure Detection** | Every WebSocket maintains an application-level `ping` / `pong` heartbeat (`50s` interval, `50s` timeout). Silent disconnects trigger automatic room forfeits and release player locks in MongoDB. |
| **Bounded Resource Footprint** | Rooms carry sliding fallback TTLs (`ROOM_TTL_SECONDS=7200`), crash-safety end TTLs (`ENDED_ROOM_TTL_SECONDS=300`), and are actively deleted immediately after final `GAME_OVER` / `OPPONENT_TIMEOUT` publication. |

---

## High-Level Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients (Browser — coden-frontend)"]
        P1["Player 1\nThree.js + CodeMirror 5 + WS"]
        P2["Player 2\nThree.js + CodeMirror 5 + WS"]
        ADMIN["Admin Console\nProblem CRUD"]
    end

    subgraph Gateway["FastAPI Async Application Server (main.py)"]
        HTTP["HTTP REST Router\napi/http/routes.py"]
        WS_MM["WebSocket /matchmaking\napi/websockets/routes.py"]
        WS_RM["WebSocket /rooms\napi/websockets/routes.py"]
        CONN["ConnectionManager\n& GameManager"]
        HB["Heartbeat Supervisor\n50s ping / 50s timeout"]
        TIMERS["Room & Wait Timers\nasyncio tasks"]
    end

    subgraph Workers["Background Async Workers & Services"]
        MM["Matchmaker Loop\nworkers/matchmaker.py"]
        JUDGE["Judge Worker\nworkers/judge.py"]
        ELO["Elo Rating Engine\nutils/elo.py"]
        MLISTEN["Match Pub/Sub Listener\nutils/redis_pubsub.py"]
        RLISTEN["Per-Room Pub/Sub Listeners\n_listen_to_room()"]
    end

    subgraph Redis["Redis / Valkey (Hot State & Event Bus)"]
        ZSET["Sorted Sets\ncoden:queue & coden:queue:metadata"]
        ROOMS["Room Documents (JSON + TTL)\ncoden:rooms:{room_id}"]
        LUA["Atomic Lua Scripts\n(Join / Score / Chat / End / Forfeit)"]
        BUS_M["Pub/Sub Channel\ncoden:matches"]
        BUS_R["Pub/Sub Channels\ncoden:rooms:{room_id}"]
    end

    subgraph External["Durable Storage & Sandboxed Execution"]
        MONGO[("MongoDB\nusers & problems")]
        COMPILER["OnlineCompiler API\nRemote Sandboxed Execution"]
    end

    P1 & P2 -->|REST + JWT| HTTP
    ADMIN -->|Admin JWT| HTTP
    P1 & P2 <-->|WS| WS_MM
    P1 & P2 <-->|WS| WS_RM

    WS_MM & WS_RM --> HB
    WS_MM & WS_RM --> CONN
    WS_RM --> TIMERS
    WS_RM -->|run / submit| JUDGE
    WS_RM -->|chat / leave| ROOMS

    MM -->|ZRANGE / ZRANGEBYSCORE Lua| ZSET
    MM -->|PUBLISH| BUS_M
    BUS_M -->|SUBSCRIBE| MLISTEN
    MLISTEN -->|Create Room + Mint Room JWTs| ROOMS
    MLISTEN -->|Notify Both Players| CONN

    JUDGE -->|POST /api/run-tests/| COMPILER
    JUDGE -->|Atomic Score Lua| LUA
    JUDGE -->|PUBLISH verdict / GAME_OVER| BUS_R

    TIMERS -->|End / Timeout Lua| LUA
    TIMERS --> ELO
    TIMERS -->|PUBLISH GAME_OVER| BUS_R
    BUS_R -->|SUBSCRIBE| RLISTEN
    RLISTEN -->|Fan-out| CONN

    LUA --- ROOMS
    HTTP & ELO & MLISTEN & WS_RM <--> MONGO
```

---

## Subsystem Deep Dives

### 1. Matchmaking Engine & Pub/Sub Handshake

Matchmaking uses two coordinated Redis **Sorted Sets** to achieve `O(log N)` rating-range queries while keeping queue age strictly ordered:

- `coden:queue` — member: `player_id`, score: `elo_rating`
- `coden:queue:metadata` — member: `player_id`, score: `enqueue_unix_timestamp`

Every tick (`1.0s` when idle, `0.5s` when actively pairing), `workers/matchmaker.py` executes `MATCHMAKING_LUA_SCRIPT` atomically:
1. Pulls the oldest `batch_size = 10` candidates from `coden:queue:metadata`.
2. For each candidate, computes wait time `w = now - t_enqueue` and expands the acceptable Elo window linearly:
   $$\Delta(w) = 20 + 3w, \quad [\text{score} - \Delta, \; \text{score} + \Delta]$$
3. Queries `ZRANGEBYSCORE` on `coden:queue` for a distinct opponent inside the window.
4. Atomically removes **both** players from both sorted sets (`ZREM`), preventing double-matching even under concurrent ticks.
5. Publishes `{player1_id, player2_id}` to `coden:matches`.

```mermaid
sequenceDiagram
    autonumber
    actor P1 as Player 1
    actor P2 as Player 2
    participant WS as FastAPI /matchmaking
    participant DB as MongoDB
    participant R as Redis (Queue + Pub/Sub)
    participant MM as Matchmaker Worker
    participant ML as listen_to_matches()

    P1->>WS: Connect WS /matchmaking?token=JWT
    WS->>DB: Verify current_status == "idle"
    WS->>R: ZADD coden:queue & coden:queue:metadata
    P2->>WS: Connect WS /matchmaking?token=JWT
    WS->>DB: Verify current_status == "idle"
    WS->>R: ZADD coden:queue & coden:queue:metadata

    loop Every 0.5s–1.0s
        MM->>R: EVAL MATCHMAKING_LUA_SCRIPT
        R-->>MM: [player1_id, player2_id] (atomically popped)
    end

    MM->>R: PUBLISH coden:matches {player1_id, player2_id}
    R-->>ML: Message delivered
    ML->>DB: Re-verify both players are "idle"
    ML->>DB: Sample 4 problems (easy, medium, hard, expert)
    ML->>R: SET coden:rooms:{room_id} (EX=ROOM_TTL_SECONDS)
    ML-->>P1: WS {status:"success", room_id, token: room_jwt_1}
    ML-->>P2: WS {status:"success", room_id, token: room_jwt_2}

    P1->>WS: Close /matchmaking & Connect WS /rooms?token=room_jwt_1
    P2->>WS: Close /matchmaking & Connect WS /rooms?token=room_jwt_2
```

---

### 2. Room Lifecycle & Finite State Machine

Each room transitions strictly forward through deterministic states guarded by Redis Lua scripts. Once a room reaches `ENDED`, all further mutations (`submit`, `join`, `forfeit`, `timer`) are rejected idempotently so duplicate `GAME_OVER` events can never fire.

```mermaid
stateDiagram-v2
    [*] --> EMPTY : createRoom() [EX=7200s]
    EMPTY --> WAITING : First player joins /rooms\n(FIRST_PLAYER_JOINED)\nStart opponent_wait_timer
    WAITING --> LIVE : Second player joins /rooms\n(MATCH_STARTED)\nSet ends_at = now + 605s\nStart room_timer
    WAITING --> ENDED : opponent_wait_timer expires\n(OPPONENT_TIMEOUT)
    WAITING --> ENDED : Player forfeits / disconnects\n(PLAYER_LEFT / HEARTBEAT_TIMEOUT)
    LIVE --> ENDED : Player solves all 4 problems\n(ALL_SOLVED)
    LIVE --> ENDED : room_timer expires\n(TIME_UP + 5s grace)
    LIVE --> ENDED : Player clicks Leave Match\n(PLAYER_LEFT)
    LIVE --> ENDED : Heartbeat fails\n(HEARTBEAT_TIMEOUT)
    ENDED --> [*] : Set EX=300s safety net\nCalculate Elo + Publish GAME_OVER\nDEL coden:rooms:{room_id}
```

- **Ranked opponent wait:** `45s` (`OPPONENT_WAIT`)
- **Custom room opponent wait:** `30 min` (`CUSTOM_OPPONENT_WAIT`)
- **Active match duration:** `605s` (`MATCH_LENGTH`, ~10 min + 5s buffer)
- **End-of-match player claim release:** Both joined players are reset from `in_game` → `idle` in MongoDB.

---

### 3. Atomic State Coordination (Redis Lua Scripts)

Every state-changing operation on `coden:rooms:{room_id}` runs inside an atomic Redis Lua script, preserving the existing key TTL (`local ttl = redis.call("TTL", key)`) on every update:

| Lua Script | Location | Responsibility |
| --- | --- | --- |
| `MATCHMAKING_LUA_SCRIPT` | `workers/matchmaker.py` | Expands Elo window by queue wait time and atomically pops a pair from both sorted sets. |
| `JOIN_CUSTOM_ROOM_SCRIPT` | `utils/redis_apis.py` | Validates custom room availability, prevents >2 players, registers `player2` across scores & problems. |
| `PLAYER_JOIN_LUA_SCRIPT` | `api/websockets/routes.py` | Registers player presence, validates membership, transitions `EMPTY → WAITING → LIVE`, sets `ends_at`. |
| `UPDATE_SCORE_SCRIPT` | `workers/judge.py` | Prevents double-scoring already-solved problems, applies score/penalty, detects `all_solved`. |
| `append_message_script` | `utils/rooms.py` | Verifies sender membership and appends `{sender_id, message, timestamp}` to room history. |
| `end_room_script` | `utils/rooms.py` | Compare-and-set transition to `ENDED` only if status matches and `ends_at <= now`; sets `EXPIRE 300`. |
| `forfeit_room_script` | `utils/rooms.py` | Ends room on `PLAYER_LEFT` / `HEARTBEAT_TIMEOUT`, assigns opponent as `winner`, sets `EXPIRE 300`. |
| `all_solved_room_script` | `utils/rooms.py` | Transitions `LIVE → ENDED` when a player finishes all 4 problems; assigns `winner`, sets `EXPIRE 300`. |

---

### 4. Remote Code Execution & Judging Pipeline

Players can invoke two execution modes over the room WebSocket:
- **`run`** (ungraded): executes against `sample_input` / `sample_output` and replies directly to the caller (`run_result` / `run_error`) with no score change or penalty.
- **`submit`** (graded): executes against full hidden `testcase_input` / `testcase_output`, updates score atomically via Lua, broadcasts to both players, and finishes the match early if `all_solved == 1`.

**Scoring Model:**
- **Accepted submission:** Points scale with problem weight and remaining time ratio in the match.
- **Penalty verdicts** (`wrong_answer`, `time_limit_exceeded`, `memory_limit_exceeded`, `output_limit_exceeded`, `runtime_error`, `compilation_error`): apply `SUBMISSION_PENALTY` (default `-100`).

```mermaid
flowchart LR
    CLIENT["Player Browser\nCodeMirror Editor"] -->|"WS {type: run / submit,\nproblem_id, language, code}"| ROUTE["WS /rooms\nroutes.py"]
    ROUTE -->|type == 'run'| RUN["run_sample_code()\nworkers/judge.py"]
    ROUTE -->|type == 'submit'| JUDGE["judge_submission()\nworkers/judge.py"]

    RUN & JUDGE --> FETCH_R["Validate room status &\ndeadline in Redis"]
    FETCH_R --> FETCH_M["Fetch testcases & weight\nfrom MongoDB"]
    FETCH_M --> EXEC["POST OnlineCompiler API\n(python-3.14 / g++-15 /\ngcc-15 / openjdk-25 / nodejs-24)"]

    EXEC -->|run| DIRECT["gm.notify_player()\nrun_result / run_error"]
    EXEC -->|submit| LUA["EVAL UPDATE_SCORE_SCRIPT\nAtomic score + penalty +\nall_solved check"]
    LUA --> PUB["PUBLISH coden:rooms:{id}\n{type:'submit', player_id,\ncurrent_score, ...}"]
    LUA -->|all_solved == 1| FINISH["finish_room_all_solved()\nElo + GAME_OVER + deleteRoom"]
    PUB --> BOTH["Both Players Receive\nLive Score & Verdict"]
```

---

### 5. Real-Time Chat & Event Fan-Out

1. Client sends `{ "type": "chat", "message": "..." }` over `/rooms`.
2. Backend calls `save_and_publish_chat()`:
   - Runs `append_message_script` in Redis (so reconnecting players receive full chat history via `prepare_payload()`).
   - Publishes `{ "type": "chat", "room_id", "sender_id", "message", "timestamp" }` to `coden:rooms:{room_id}`.
3. `_listen_to_room()` receives the event and calls `GameManager.notify_room()`, delivering the message to both players' active WebSockets.
4. Empty or invalid sends return `chat_error` directly to the sender.

---

### 6. Fault Tolerance, Heartbeats & Self-Healing Listeners

Cloud Redis/Valkey proxies (such as Render's external TLS proxy) periodically close idle connections, and `redis-py 8.0.0` changed its default `socket_timeout` from `None` to **`5` seconds**. CODEN handles this with three layers of resilience:

```mermaid
flowchart TB
    subgraph ClientCfg["Shared Redis Factory (core/redis.py)"]
        OPT["socket_timeout = None\nsocket_connect_timeout = 10\nsocket_keepalive = True\nhealth_check_interval = 30"]
    end

    subgraph Listeners["Self-Healing Pub/Sub Loops"]
        ML["listen_to_matches()\nutils/redis_pubsub.py"]
        RL["_listen_to_room(room_id)\napi/websockets/managers.py"]
        RECONN["On Disconnect:\n• Log error\n• Verify active room sockets\n• Close old pubsub/client\n• Sleep 1s & re-subscribe"]
    end

    subgraph WSHB["WebSocket Liveness"]
        PING["Every 50s: send {type:'ping'}"]
        PONG["Wait 50s for {type:'pong'}"]
        FAIL["On Timeout in /rooms:\nforfeit_room(HEARTBEAT_TIMEOUT)\n→ Release players to 'idle'\n→ Update Elo & publish GAME_OVER"]
    end

    OPT --> ML & RL
    ML & RL -->|Exception != CancelledError| RECONN
    RECONN -->|Fresh client| ML & RL
    PING --> PONG -->|Timeout| FAIL
```

- **Clean Match Exit:** Clicking **Leave match** sends `{ "type": "leave" }`, triggering `forfeit_room(..., reason="PLAYER_LEFT")`, stopping the room timer, returning a `leave_ack`, and resetting both players to `idle` so neither player gets stuck `in_game`.
- **Automatic Listener Shutdown:** `_listen_to_room()` exits cleanly as soon as it forwards `GAME_OVER` or `OPPONENT_TIMEOUT`, or when no WebSockets remain in `manager.connections[room_id]`.

---

### 7. Elo Rating Service & Dual-Store Persistence

When a `LIVE` match terminates (`TIME_UP`, `ALL_SOLVED`, `PLAYER_LEFT`, or `HEARTBEAT_TIMEOUT`), `utils/elo.py` computes rating updates using the standard logistic expected score formula with `K = 32`:

$$E_1 = \frac{1}{1 + 10^{(R_2 - R_1)/400}}, \qquad R_i' = R_i + K (S_i - E_i)$$

where $S_1 \in \{1.0, 0.5, 0.0\}$ for win, draw, and loss respectively. Updated ratings are persisted to MongoDB (`users.score`), and the exact `{old, new, delta}` payload is embedded directly in the `GAME_OVER` event so the frontend renders final results instantaneously.

---

### 8. Frontend Client Architecture

The client (`coden-frontend/`) is a zero-build, framework-free SPA with a monochrome brutalist aesthetic:

- **Interactive 3D Landing Page (`scene.js`):** Procedural Three.js runestone obelisk with carved code glyphs, orbiting iron rings, parallax mountain ridges, dynamic fog, snow particles, and a live compass strip synced to rotation (with optional Spline scene override via `config.js`).
- **Arena IDE (`index.html`, `app.js`, `styles.css`):**
  - Resizable split panes (problem statement / chat on left, editor / console on right)
  - **CodeMirror 5** editor with theme-aware syntax highlighting (`Python`, `C++`, `C`, `Java`, `JavaScript`), auto-close/match brackets, per-problem/per-language draft persistence, and shortcuts (`Ctrl/⌘ + Enter` to submit, `Ctrl/⌘ + '` to run samples)
  - Markdown problem rendering via `marked` + `DOMPurify`
  - **Calculating Results** overlay between `0:00` / `ENDED` and receipt of the authoritative `GAME_OVER` payload
  - Real-time chat tab with unread badge counter and auto-scroll
  - Defaults to **dark mode** with persistent dark/light theme toggle
- **Admin Dashboard:** Full CRUD management for problem statements, difficulties, weights, sample cases, and hidden test cases.

---

## API & WebSocket Protocol Reference

### HTTP REST Endpoints (`/api`)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Lightweight readiness probe (`{"status": "ok"}`) for Render / load balancers. |
| `POST` | `/api/register` | Public | Register a new player account (bcrypt-hashed password). |
| `POST` | `/api/login` | Public | Authenticate player and issue JWT (30h TTL). |
| `POST` | `/api/admin/login` | Public | Authenticate admin user and issue admin JWT. |
| `GET` | `/api/profile` | Bearer JWT | Fetch current user's profile and rating. |
| `GET` | `/api/profile/{user_id}` | Public | Lookup another player's public profile and rating. |
| `POST` | `/api/rooms/custom` | Bearer JWT | Create a private custom room and return room code + room JWT. |
| `POST` | `/api/rooms/custom/{room_id}/join` | Bearer JWT | Atomically join a custom room as `player2`. |
| `GET` | `/api/problems` | Admin JWT | List all problems in the bank. |
| `GET` | `/api/problems/{problem_id}` | Admin JWT | Fetch a single problem definition. |
| `POST` | `/api/problems` | Admin JWT | Create a new problem with sample & hidden test cases. |
| `PATCH` | `/api/problems/{problem_id}` | Admin JWT | Partially update a problem. |
| `DELETE` | `/api/problems/{problem_id}` | Admin JWT | Delete a problem. |

### WebSocket Endpoints

| Endpoint | Client → Server Messages | Server → Client Events |
| --- | --- | --- |
| `WS /matchmaking?token=<jwt>` | `{type: "pong"}` | `ping`, `{status: "success", room_id, token}`, `{status: "error", ...}` |
| `WS /rooms?token=<room_jwt>` | `run`, `submit`, `chat`, `leave` / `forfeit`, `pong` | `waiting`, initial room payload, `run_result` / `run_error`, `submit` / `submit_error`, `chat` / `chat_error`, `leave_ack`, `GAME_OVER`, `OPPONENT_TIMEOUT`, `ping` |

---

## Data & Memory Management (TTL + Active Reclamation)

To prevent unbounded Redis RAM growth (especially on free/small instances such as Render's 25 MB Key Value tier):

1. **Creation TTL:** `createRoom()` sets `EX=ROOM_TTL_SECONDS` (default `7200s` / 2 hours).
2. **TTL Preservation:** Every in-match Lua `SET` reads the remaining `TTL` and re-applies it so active rooms never become immortal.
3. **End-of-Match Safety Net:** `end_room_script`, `forfeit_room_script`, and `all_solved_room_script` shorten expiry to `ENDED_ROOM_TTL_SECONDS` (default `300s` / 5 min) in case the process crashes before cleanup.
4. **Immediate Deletion:** `deleteRoom(room_id)` explicitly removes `coden:rooms:{room_id}` right after final Elo updates and `GAME_OVER` / `OPPONENT_TIMEOUT` publication.
5. **Recommended Eviction Policy:** `volatile-ttl` — protects non-expiring matchmaking queue keys while evicting expiring room keys first under memory pressure.

---

## Repository Structure

```text
Coden/
├── assets/
│   └── logo.jpg                 # Brand logo used in README & docs
├── main.py                      # FastAPI entrypoint, CORS, lifespan workers, /health
├── requirements.txt             # Python dependencies
├── api/
│   ├── http/
│   │   └── routes.py            # Auth, profiles, custom rooms, admin problem CRUD
│   └── websockets/
│       ├── managers.py          # ConnectionManager, GameManager, auto-reconnecting _listen_to_room
│       └── routes.py            # /matchmaking & /rooms WS handlers, heartbeat, PLAYER_JOIN_LUA_SCRIPT
├── core/
│   ├── database.py              # MongoDB Motor pool & atomic player status locks
│   └── redis.py                 # Shared REDIS_URL/REDIS_URI client factory, keepalive & TTL config
├── models/
│   └── domain.py                # Pydantic User & Problem schemas
├── utils/
│   ├── elo.py                   # Elo calculation & MongoDB persistence
│   ├── general.py               # ID generators, JWT sign/verify, room payload hydration
│   ├── problem.py               # Difficulty-balanced problem sampler
│   ├── redis_apis.py            # Queue ops, createRoom, deleteRoom, JOIN_CUSTOM_ROOM_SCRIPT
│   ├── redis_pubsub.py          # Match publisher & auto-reconnecting listen_to_matches()
│   └── rooms.py                 # Chat, forfeit, all-solved, timers & Lua scripts
├── workers/
│   ├── judge.py                 # OnlineCompiler runner, sample run, UPDATE_SCORE_SCRIPT
│   └── matchmaker.py            # Expanding-window Lua matchmaking loop
├── coden-frontend/              # Production web client
│   ├── index.html               # SPA views, dialogs, calculating overlay
│   ├── styles.css               # Monochrome theme + CodeMirror syntax highlighting
│   ├── app.js                   # WebSocket state machine, editor, chat, results
│   ├── scene.js                 # Three.js interactive landing runestone
│   ├── config.js                # Backend URL & optional Spline URL
│   └── logo.jpg                 # Favicon & navbar brand mark
└── test-frontend/               # Minimal diagnostic client
```

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MONGO_URI` | Yes | `mongodb://localhost:27017` | MongoDB connection string (e.g., MongoDB Atlas). |
| `MONGO_DB_NAME` | No | `coden_game` | MongoDB database name. |
| `REDIS_URL` / `REDIS_URI` | Yes | `redis://localhost:6379` | Redis/Valkey connection URL (`redis://` internal or `rediss://` external TLS). |
| `SECRET_KEY` | Yes | — | JWT signing secret (use **32+ random bytes** for HS256). |
| `ALGORITHM` | No | `HS256` | JWT signing algorithm. |
| `JUDGE_KEY` | Yes | — | API key for `OnlineCompiler` code execution. |
| `SUBMISSION_PENALTY` | No | `-100` | Score penalty applied on failing graded submissions. |
| `ROOM_TTL_SECONDS` | No | `7200` | Fallback TTL for active/abandoned rooms in Redis. |
| `ENDED_ROOM_TTL_SECONDS` | No | `300` | Crash-safety TTL applied when a room transitions to `ENDED`. |

---

## Local Development

### 1. Prerequisites
- Python `3.11+`
- Running Redis instance (local `redis://localhost:6379` or cloud external `rediss://...` URL)
- MongoDB instance (local or Atlas)
- `OnlineCompiler` API key

### 2. Backend Setup
```bash
git clone https://github.com/Shreyas-V06/Coden.git
cd Coden
python -m venv venv
# Windows:
venv\Scripts\activate
# macOS / Linux:
source venv/bin/activate

pip install -r requirements.txt
```

Create a `.env` file in the project root:
```env
MONGO_URI=mongodb+srv://<user>:<password>@<cluster>/
REDIS_URI=redis://localhost:6379
SECRET_KEY=<32+ character random secret>
ALGORITHM=HS256
JUDGE_KEY=<your-onlinecompiler-api-key>
```

Start the server:
```bash
uvicorn main:app --host 0.0.0.0 --port 8000 --workers 1
```
Verify readiness: `GET http://localhost:8000/health` → `{"status":"ok"}`.

### 3. Frontend Setup
Open `coden-frontend/config.js` and verify `BACKEND_URL`:
```js
window.CODEN_CONFIG = Object.freeze({
  BACKEND_URL: "http://localhost:8000",
  SPLINE_SCENE_URL: "",
});
```
Serve `coden-frontend/` with any static server (e.g., `python -m http.server 5500 --directory coden-frontend`) and open `http://localhost:5500`.

---

## Deployment (Render.com)

### 1. Redis (Key Value) Instance
- **Region:** Same as your Web Service (enables private networking)
- **Maxmemory Policy:** `volatile-ttl`
- **Persistence Mode:** `Off` (permanent state lives in MongoDB; rooms are ephemeral)
- Copy the **Internal Key Value URL** (`redis://red-...:6379`).

### 2. FastAPI Web Service
- **Runtime:** Python 3
- **Build Command:** `pip install -r requirements.txt`
- **Start Command:** `uvicorn main:app --host 0.0.0.0 --port $PORT --workers 1`
- **Health Check Path:** `/health`
- **Environment Variables:** Set `REDIS_URL` (internal URL), `MONGO_URI`, `SECRET_KEY`, `ALGORITHM`, and `JUDGE_KEY`.
- **Important:** Always keep `--workers 1` because `ConnectionManager` and `GameManager` hold live WebSocket objects in process memory.

### 3. Frontend
Point `coden-frontend/config.js` `BACKEND_URL` to your deployed `https://<service>.onrender.com` URL and host `coden-frontend/` on any static host (Render Static Site, Vercel, Netlify, GitHub Pages).

---

## Horizontal Scaling Notes

Today, CODEN runs as a single async gateway process paired with externalized Redis and MongoDB state. Because **every cross-player event already traverses Redis Pub/Sub** and **all room state is stored atomically in Redis via Lua**, scaling horizontally requires only minimal architectural changes:

- **Stateless WebSocket Gateways:** Run N gateway replicas behind a WebSocket-aware load balancer; because `_listen_to_room()` subscribes each replica to `coden:rooms:{room_id}`, two players connected to *different* gateway nodes still communicate seamlessly.
- **Singleton Matchmaker & Timers:** Move `workers/matchmaker.py` and match expiration timers into a dedicated worker service (or guard with a Redis leader-election lock / delayed queue) so only one instance pairs players and fires `TIME_UP`.
- **Dedicated Judge Worker Pool:** Replace inline `httpx` calls with a Redis Stream / Celery / ARQ queue so bursts of code submissions can scale independently from WebSocket gateways.

---

<div align="center">
  <sub>Built by <strong>Shreyas Vakkiyel</strong> · <a href="https://portfolio.shreyasvakkiyel.me">portfolio.shreyasvakkiyel.me</a></sub>
</div>
