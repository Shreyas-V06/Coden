let authToken = null;
let adminToken = null;
let currentUser = null;
let mmSocket = null;
let roomSocket = null;
let roomState = null;
let timerInterval = null;
let currentProblemIndex = 0;
let codeEditor = null;

const $ = (id) => document.getElementById(id);

function getHttpBase() {
  return $("backendUrl").value.trim().replace(/\/+$/, "");
}

function getWsBase() {
  const http = getHttpBase();
  if (http.startsWith("https://")) return "wss://" + http.slice(8);
  if (http.startsWith("http://")) return "ws://" + http.slice(7);
  return http;
}

function log(label, data) {
  const time = new Date().toLocaleTimeString();
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  $("log").textContent = `[${time}] ${label}\n${text}\n\n` + $("log").textContent;
}

function setStatus(text) {
  $("globalStatus").textContent = text;
}

function decodeJwt(token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(part));
  } catch {
    return null;
  }
}

function showSection(sectionId) {
  ["authSection", "adminSection", "matchmakingSection", "roomSection"].forEach((id) => {
    $(id).classList.toggle("hidden", id !== sectionId);
  });
}

function getEditorMode(lang) {
  const map = {
    python: "python",
    cpp: "text/x-c++src",
    c: "text/x-csrc",
    java: "text/x-java",
    javascript: "javascript",
  };
  return map[lang] || "python";
}

function ensureCodeEditor() {
  if (codeEditor) {
    codeEditor.refresh();
    return;
  }
  if (typeof CodeMirror === "undefined") return;
  const textarea = $("codeInput");
  if (!textarea) return;
  codeEditor = CodeMirror.fromTextArea(textarea, {
    mode: getEditorMode($("languageSelect").value),
    lineNumbers: true,
    autoCloseBrackets: true,
    matchBrackets: true,
    indentUnit: 4,
    tabSize: 4,
    indentWithTabs: false,
    extraKeys: {
      Tab: (cm) => cm.replaceSelection("    ", "end"),
    },
  });
}

function getCodeValue() {
  return codeEditor ? codeEditor.getValue() : $("codeInput").value;
}

function autoFormatCode() {
  if (!codeEditor) return;
  const totalLines = codeEditor.lineCount();
  codeEditor.operation(() => {
    for (let i = 0; i < totalLines; i++) {
      codeEditor.indentLine(i, "smart");
    }
  });
}

function setLastEvent(data) {
  $("lastEvent").textContent =
    typeof data === "string" ? data : JSON.stringify(data, null, 2);
}

// ---------- AUTH ----------
$("registerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {
    username: $("regUsername").value.trim(),
    email: $("regEmail").value.trim(),
    password: $("regPassword").value,
  };
  try {
    const res = await fetch(`${getHttpBase()}/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    $("authOutput").textContent = `REGISTER (${res.status}):\n` + JSON.stringify(data, null, 2);
    log(`HTTP POST /api/register (${res.status})`, data);
  } catch (err) {
    $("authOutput").textContent = `REGISTER ERROR: ${err}`;
    log("REGISTER ERROR", String(err));
  }
});

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {
    username: $("loginUsername").value.trim(),
    password: $("loginPassword").value,
  };
  try {
    const res = await fetch(`${getHttpBase()}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    $("authOutput").textContent = `LOGIN (${res.status}):\n` + JSON.stringify(data, null, 2);
    log(`HTTP POST /api/login (${res.status})`, data);

    if (data.success && data.token) {
      authToken = data.token;
      currentUser = decodeJwt(data.token);
      $("meUsername").textContent = currentUser?.username ?? "-";
      $("meUserId").textContent = currentUser?.userid ?? "-";
      $("meScore").textContent = currentUser?.score ?? 0;
      setStatus(`Logged in as ${currentUser?.username} (${currentUser?.userid})`);
      showSection("matchmakingSection");
    }
  } catch (err) {
    $("authOutput").textContent = `LOGIN ERROR: ${err}`;
    log("LOGIN ERROR", String(err));
  }
});

$("logoutBtn").addEventListener("click", () => {
  if (mmSocket) mmSocket.close();
  if (roomSocket) roomSocket.close();
  authToken = null;
  currentUser = null;
  setStatus("Not logged in");
  showSection("authSection");
});

// ---------- ADMIN ----------
$("adminLoginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {
    username: $("adminUsername").value.trim(),
    password: $("adminPassword").value,
  };
  try {
    const res = await fetch(`${getHttpBase()}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    $("authOutput").textContent = `ADMIN LOGIN (${res.status}):\n` + JSON.stringify(data, null, 2);
    log(`HTTP POST /api/admin/login (${res.status})`, data);

    if (res.ok && data.success && data.token) {
      adminToken = data.token;
      const decoded = decodeJwt(data.token);
      $("adminUserLabel").textContent = `${decoded?.username ?? "-"} (${decoded?.userid ?? "-"})`;
      setStatus(`Admin logged in as ${decoded?.username}`);
      showSection("adminSection");
      await loadAdminProblems();
    }
  } catch (err) {
    $("authOutput").textContent = `ADMIN LOGIN ERROR: ${err}`;
    log("ADMIN LOGIN ERROR", String(err));
  }
});

$("adminLogoutBtn").addEventListener("click", () => {
  adminToken = null;
  setStatus("Not logged in");
  showSection("authSection");
});

async function loadAdminProblems() {
  if (!adminToken) return;
  try {
    const res = await fetch(`${getHttpBase()}/api/problems`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const data = await res.json();
    log(`HTTP GET /api/problems (${res.status})`, data);
    const list = $("adminProblemsList");
    list.innerHTML = "";
    if (!res.ok || !Array.isArray(data.problems) || !data.problems.length) {
      list.textContent = data.detail || "No problems found.";
      return;
    }
    for (const prob of data.problems) {
      const row = document.createElement("div");
      row.className = "problem";
      row.innerHTML = `<strong>[${prob.difficulty}] ${prob.problem_id}</strong> (weight: ${prob.weight}) `;
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.textContent = "Edit";
      editBtn.onclick = () => startEditProblem(prob);
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = "Delete";
      delBtn.onclick = () => deleteAdminProblem(prob.problem_id);
      row.appendChild(editBtn);
      row.appendChild(document.createTextNode(" "));
      row.appendChild(delBtn);
      list.appendChild(row);
    }
  } catch (err) {
    $("adminOutput").textContent = `LOAD PROBLEMS ERROR: ${err}`;
  }
}

function startEditProblem(prob) {
  $("adminEditProblemId").value = prob.problem_id;
  $("adminFormTitle").textContent = `Edit Problem: ${prob.problem_id}`;
  $("adminSaveBtn").textContent = "Save Changes";
  $("adminCancelEditBtn").classList.remove("hidden");
  $("adminDifficulty").value = prob.difficulty;
  $("adminWeight").value = prob.weight;
  $("adminStatement").value = prob.problem_statement || "";
  $("adminTcIn").value = JSON.stringify(prob.testcase_input || [], null, 2);
  $("adminTcOut").value = JSON.stringify(prob.testcase_output || [], null, 2);
  $("adminSampleIn").value = JSON.stringify(prob.sample_input || [], null, 2);
  $("adminSampleOut").value = JSON.stringify(prob.sample_output || [], null, 2);
}

function resetAdminForm() {
  $("adminEditProblemId").value = "";
  $("adminFormTitle").textContent = "Add Problem";
  $("adminSaveBtn").textContent = "Add Problem";
  $("adminCancelEditBtn").classList.add("hidden");
  $("adminProblemForm").reset();
  $("adminWeight").value = "1.0";
}

$("adminCancelEditBtn").addEventListener("click", resetAdminForm);
$("adminRefreshBtn").addEventListener("click", loadAdminProblems);

async function deleteAdminProblem(problemId) {
  if (!adminToken || !confirm(`Delete problem ${problemId}?`)) return;
  const res = await fetch(`${getHttpBase()}/api/problems/${encodeURIComponent(problemId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const data = await res.json();
  $("adminOutput").textContent = `DELETE (${res.status}):\n` + JSON.stringify(data, null, 2);
  log(`HTTP DELETE /api/problems/${problemId} (${res.status})`, data);
  await loadAdminProblems();
}

$("adminProblemForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!adminToken) return;
  try {
    const sampleInRaw = $("adminSampleIn").value.trim();
    const sampleOutRaw = $("adminSampleOut").value.trim();
    const body = {
      difficulty: $("adminDifficulty").value,
      weight: parseFloat($("adminWeight").value),
      problem_statement: $("adminStatement").value,
      testcase_input: JSON.parse($("adminTcIn").value),
      testcase_output: JSON.parse($("adminTcOut").value),
      sample_input: sampleInRaw ? JSON.parse(sampleInRaw) : [],
      sample_output: sampleOutRaw ? JSON.parse(sampleOutRaw) : [],
    };
    const editId = $("adminEditProblemId").value.trim();
    const url = editId
      ? `${getHttpBase()}/api/problems/${encodeURIComponent(editId)}`
      : `${getHttpBase()}/api/problems`;
    const method = editId ? "PATCH" : "POST";
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    $("adminOutput").textContent = `${method} (${res.status}):\n` + JSON.stringify(data, null, 2);
    log(`HTTP ${method} ${url} (${res.status})`, data);
    if (res.ok) {
      resetAdminForm();
      await loadAdminProblems();
    }
  } catch (err) {
    $("adminOutput").textContent = `SAVE ERROR: ${err}`;
  }
});

// ---------- MATCHMAKING ----------
$("joinQueueBtn").addEventListener("click", () => {
  if (!authToken) return;
  const url = `${getWsBase()}/matchmaking?token=${encodeURIComponent(authToken)}`;
  mmSocket = new WebSocket(url);
  $("joinQueueBtn").disabled = true;
  $("leaveQueueBtn").disabled = false;
  $("queueStatus").textContent = "Connecting to matchmaking...";
  setStatus("Joining matchmaking...");

  mmSocket.onopen = () => {
    $("queueStatus").textContent = "In matchmaking queue. Waiting for opponent...";
    setStatus("In matchmaking queue");
    log("WS /matchmaking OPEN", url);
  };

  mmSocket.onmessage = (event) => {
    try {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        data = event.data;
      }
      log("WS /matchmaking RECV", data);

      if (data && data.type === "ping") {
        mmSocket.send(JSON.stringify({ type: "pong" }));
        log("WS /matchmaking SEND", { type: "pong" });
        return;
      }

      if (data && data.status === "success" && data.token && data.room_id) {
        $("queueStatus").textContent = `Matched! Joining room ${data.room_id}...`;
        const roomToken = data.token;
        const roomId = data.room_id;
        connectToRoom(roomId, roomToken);
        if (mmSocket && mmSocket.readyState === WebSocket.OPEN) {
          mmSocket.close(1000, "Matched");
        }
        return;
      }

      if (data && data.status === "error") {
        $("queueStatus").textContent = `Error: ${data.message || JSON.stringify(data)}`;
      }
    } catch (err) {
      log("MATCHMAKING MESSAGE ERROR", String(err));
      $("queueStatus").textContent = `Frontend error handling match: ${err}`;
    }
  };

  mmSocket.onerror = (err) => {
    log("WS /matchmaking ERROR", String(err));
    $("queueStatus").textContent = "Matchmaking WebSocket error.";
  };

  mmSocket.onclose = (event) => {
    log("WS /matchmaking CLOSE", { code: event.code, reason: event.reason });
    $("joinQueueBtn").disabled = false;
    $("leaveQueueBtn").disabled = true;
    if (!roomSocket) {
      $("queueStatus").textContent = `Disconnected (code=${event.code}, reason=${event.reason || "none"})`;
      setStatus(`Matchmaking closed (code=${event.code}, reason=${event.reason || "none"})`);
    }
    mmSocket = null;
  };
});

$("leaveQueueBtn").addEventListener("click", () => {
  if (mmSocket) {
    mmSocket.close(1000, "User left queue");
  }
});

// ---------- CUSTOM ROOMS ----------
$("createCustomRoomBtn").addEventListener("click", async () => {
  if (!authToken) return;
  try {
    const res = await fetch(`${getHttpBase()}/api/rooms/custom`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const data = await res.json();
    log(`HTTP POST /api/rooms/custom (${res.status})`, data);
    if (res.ok && data.success && data.token && data.room_id) {
      $("customRoomStatus").textContent = `Created custom room ${data.room_id}`;
      connectToRoom(data.room_id, data.token);
    } else {
      $("customRoomStatus").textContent = `Error: ${data.detail || JSON.stringify(data)}`;
    }
  } catch (err) {
    $("customRoomStatus").textContent = `Create custom room error: ${err}`;
    log("CREATE CUSTOM ROOM ERROR", String(err));
  }
});

$("joinCustomRoomBtn").addEventListener("click", async () => {
  if (!authToken) return;
  const roomId = $("customRoomIdInput").value.trim();
  if (!roomId) {
    $("customRoomStatus").textContent = "Enter a room_id to join.";
    return;
  }
  try {
    const res = await fetch(`${getHttpBase()}/api/rooms/custom/${encodeURIComponent(roomId)}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const data = await res.json();
    log(`HTTP POST /api/rooms/custom/${roomId}/join (${res.status})`, data);
    if (res.ok && data.success && data.token && data.room_id) {
      $("customRoomStatus").textContent = `Joining custom room ${data.room_id}...`;
      connectToRoom(data.room_id, data.token);
    } else {
      $("customRoomStatus").textContent = `Error: ${data.detail || JSON.stringify(data)}`;
    }
  } catch (err) {
    $("customRoomStatus").textContent = `Join custom room error: ${err}`;
    log("JOIN CUSTOM ROOM ERROR", String(err));
  }
});

// ---------- PROFILE ----------
$("viewMyProfileBtn").addEventListener("click", async () => {
  if (!authToken) return;
  try {
    const res = await fetch(`${getHttpBase()}/api/profile`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const data = await res.json();
    $("profileOutput").textContent = `MY PROFILE (${res.status}):\n` + JSON.stringify(data, null, 2);
    log(`HTTP GET /api/profile (${res.status})`, data);
    if (res.ok && data.success && data.profile) {
      $("meScore").textContent = data.profile.score ?? 0;
    }
  } catch (err) {
    $("profileOutput").textContent = `PROFILE ERROR: ${err}`;
    log("PROFILE ERROR", String(err));
  }
});

$("lookupProfileBtn").addEventListener("click", async () => {
  const userId = $("lookupUserIdInput").value.trim();
  if (!userId) {
    $("profileOutput").textContent = "Enter a user_id to look up.";
    return;
  }
  try {
    const res = await fetch(`${getHttpBase()}/api/profile/${encodeURIComponent(userId)}`);
    const data = await res.json();
    $("profileOutput").textContent = `PROFILE (${res.status}):\n` + JSON.stringify(data, null, 2);
    log(`HTTP GET /api/profile/${userId} (${res.status})`, data);
  } catch (err) {
    $("profileOutput").textContent = `LOOKUP PROFILE ERROR: ${err}`;
    log("LOOKUP PROFILE ERROR", String(err));
  }
});

// ---------- ROOM ----------
function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function startTimer(endsAtUnix) {
  stopTimer();
  if (!endsAtUnix) {
    $("timeRemaining").textContent = "-";
    return;
  }
  const update = () => {
    const remaining = Math.max(0, Math.floor(endsAtUnix - Date.now() / 1000));
    const mins = Math.floor(remaining / 60);
    const secs = String(remaining % 60).padStart(2, "0");
    $("timeRemaining").textContent = `${mins}:${secs}`;
    if (remaining <= 0) stopTimer();
  };
  update();
  timerInterval = setInterval(update, 1000);
}

function renderRoom(data) {
  roomState = data;
  $("roomId").textContent = data.room_id ?? "-";
  $("roomStatus").textContent = data.status ?? "-";

  const p1 = data.player1 ?? "-";
  const p2 = data.player2 ?? "-";
  $("p1Id").textContent = p1 + (p1 === currentUser?.userid ? " (you)" : "");
  $("p2Id").textContent = p2 + (p2 === currentUser?.userid ? " (you)" : "");
  $("p1Score").textContent = data.scores?.[p1] ?? 0;
  $("p2Score").textContent = data.scores?.[p2] ?? 0;

  if (data.ends_at) {
    startTimer(data.ends_at);
  }

  const problems = Array.isArray(data.problems) ? data.problems : [];
  const select = $("problemSelect");
  const prevSelected = select.value;

  select.innerHTML = "";

  if (problems.length === 0) {
    $("problemNav").innerHTML = "";
    $("problemsList").textContent = "No problems loaded yet.";
    return;
  }

  for (const prob of problems) {
    const opt = document.createElement("option");
    opt.value = prob.problem_id;
    opt.textContent = `${prob.difficulty} - ${prob.problem_id}`;
    select.appendChild(opt);
  }

  if (prevSelected) {
    const idx = problems.findIndex((p) => p.problem_id === prevSelected);
    currentProblemIndex = idx >= 0 ? idx : 0;
  } else {
    currentProblemIndex = 0;
  }

  renderActiveProblem();

  if (Array.isArray(data.messages)) {
    renderChatHistory(data.messages);
  }
}

function renderChatHistory(messages) {
  const el = $("chatMessages");
  if (!el) return;
  if (!messages.length) {
    el.textContent = "No messages yet.";
    return;
  }
  el.textContent = messages
    .map((m) => {
      const label = m.sender_id === currentUser?.userid ? `${m.sender_id} (you)` : m.sender_id;
      return `${label}: ${m.message}`;
    })
    .join("\n");
}

function appendChatMessage(entry) {
  const el = $("chatMessages");
  if (!el) return;
  const label = entry.sender_id === currentUser?.userid ? `${entry.sender_id} (you)` : entry.sender_id;
  const line = `${label}: ${entry.message}`;
  if (el.textContent === "No messages yet.") {
    el.textContent = line;
  } else {
    el.textContent += `\n${line}`;
  }
}

function renderMarkdown(mdText) {
  if (typeof marked !== "undefined" && typeof marked.parse === "function") {
    try {
      const rawHtml = marked.parse(mdText || "");
      if (typeof DOMPurify !== "undefined" && typeof DOMPurify.sanitize === "function") {
        return DOMPurify.sanitize(rawHtml);
      }
      return rawHtml;
    } catch (err) {
      log("MARKDOWN RENDER ERROR", String(err));
    }
  }
  const div = document.createElement("div");
  div.textContent = mdText || "";
  return div.innerHTML;
}

function renderActiveProblem() {
  const problems = Array.isArray(roomState?.problems) ? roomState.problems : [];
  const problemsList = $("problemsList");
  const select = $("problemSelect");
  let nav = $("problemNav");
  if (!nav && problemsList && problemsList.parentNode) {
    nav = document.createElement("div");
    nav.id = "problemNav";
    nav.className = "problem-nav";
    problemsList.parentNode.insertBefore(nav, problemsList);
  }

  if (nav) nav.innerHTML = "";
  problemsList.innerHTML = "";

  if (problems.length === 0) {
    problemsList.textContent = "No problems loaded yet.";
    return;
  }

  currentProblemIndex = Math.max(0, Math.min(currentProblemIndex, problems.length - 1));

  if (nav) {
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.textContent = "< Prev";
    prevBtn.disabled = currentProblemIndex === 0;
    prevBtn.onclick = () => {
      currentProblemIndex -= 1;
      renderActiveProblem();
    };
    nav.appendChild(prevBtn);

    problems.forEach((prob, idx) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.textContent = `${idx + 1}. ${prob.difficulty}`;
      if (idx === currentProblemIndex) tab.className = "active";
      tab.onclick = () => {
        currentProblemIndex = idx;
        renderActiveProblem();
      };
      nav.appendChild(tab);
    });

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.textContent = "Next >";
    nextBtn.disabled = currentProblemIndex === problems.length - 1;
    nextBtn.onclick = () => {
      currentProblemIndex += 1;
      renderActiveProblem();
    };
    nav.appendChild(nextBtn);
  }

  const prob = problems[currentProblemIndex];
  const div = document.createElement("div");
  div.className = "problem";
  const header = document.createElement("div");
  header.innerHTML = `<strong>[${prob.difficulty}] ${prob.problem_id}</strong> (${currentProblemIndex + 1}/${problems.length})`;
  div.appendChild(header);

  const body = document.createElement("div");
  body.className = "markdown-body";
  body.innerHTML = renderMarkdown(prob.problem_statement ?? "");
  div.appendChild(body);

  problemsList.appendChild(div);
  select.value = prob.problem_id;
}

function updateScore(playerId, newScore) {
  if (!roomState || newScore === null || newScore === undefined) return;
  if (!roomState.scores) roomState.scores = {};
  roomState.scores[playerId] = newScore;
  if (playerId === roomState.player1) $("p1Score").textContent = newScore;
  if (playerId === roomState.player2) $("p2Score").textContent = newScore;
}

function connectToRoom(roomId, roomToken) {
  stopTimer();
  roomState = null;
  $("roomId").textContent = roomId;
  $("roomStatus").textContent = "CONNECTING";
  $("timeRemaining").textContent = "-";
  $("p1Id").textContent = "-";
  $("p2Id").textContent = "-";
  $("p1Score").textContent = "0";
  $("p2Score").textContent = "0";
  $("problemsList").textContent = "Waiting for room payload...";
  $("problemSelect").innerHTML = "";
  if ($("chatMessages")) $("chatMessages").textContent = "No messages yet.";
  setLastEvent(`Connecting to room ${roomId}...`);
  showSection("roomSection");
  ensureCodeEditor();
  setStatus(`In room ${roomId}`);

  const url = `${getWsBase()}/rooms?token=${encodeURIComponent(roomToken)}`;
  roomSocket = new WebSocket(url);

  roomSocket.onopen = () => {
    log("WS /rooms OPEN", url);
  };

  roomSocket.onmessage = (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      data = event.data;
    }
    log("WS /rooms RECV", data);
    setLastEvent(data);

    if (!data || typeof data !== "object") return;

    if (data.type === "ping") {
      if (roomSocket && roomSocket.readyState === WebSocket.OPEN) {
        roomSocket.send(JSON.stringify({ type: "pong" }));
        log("WS /rooms SEND", { type: "pong" });
      }
      return;
    }

    if (data.type === "waiting") {
      $("roomStatus").textContent = data.status || "WAITING";
      return;
    }

    if (data.type === "chat") {
      appendChatMessage(data);
      return;
    }

    // Initial room payload (sent on MATCH_STARTED / reconnect)
    if (data.room_id && data.player1 && data.player2 && data.problems) {
      renderRoom(data);
      return;
    }

    if (data.type === "submit") {
      updateScore(data.player_id, data.current_score);
      return;
    }

    if (data.type === "submit_error" || data.type === "run_result" || data.type === "run_error") {
      return;
    }

    if (data.type === "GAME_OVER" || data.type === "OPPONENT_TIMEOUT") {
      $("roomStatus").textContent = data.type;
      stopTimer();
      const winnerText = data.winner
        ? data.winner === currentUser?.userid
          ? `You won! (${data.winner})`
          : `Winner: ${data.winner}`
        : "Draw";
      const reasonText = data.reason ? ` | Reason: ${data.reason}` : "";
      setStatus(`Room ended: ${data.type} | ${winnerText}${reasonText}`);
      return;
    }

    if (data.status === "error") {
      setStatus(`Room error: ${data.message || JSON.stringify(data)}`);
    }
  };

  roomSocket.onerror = (err) => {
    log("WS /rooms ERROR", String(err));
    setLastEvent(`Room WebSocket error: ${err}`);
  };

  roomSocket.onclose = (event) => {
    stopTimer();
    const info = { code: event.code, reason: event.reason || "none" };
    log("WS /rooms CLOSE", info);
    setLastEvent({ event: "DISCONNECTED", ...info });
    setStatus(`Room disconnected (code=${info.code}, reason=${info.reason})`);
    roomSocket = null;
  };
}

$("languageSelect").addEventListener("change", () => {
  if (codeEditor) {
    codeEditor.setOption("mode", getEditorMode($("languageSelect").value));
  }
});

$("formatBtn").addEventListener("click", () => {
  autoFormatCode();
});

$("runBtn").addEventListener("click", () => {
  if (!roomSocket || roomSocket.readyState !== WebSocket.OPEN) {
    setLastEvent("Not connected to room WebSocket.");
    return;
  }
  const problemId = $("problemSelect").value;
  const language = $("languageSelect").value;
  const code = getCodeValue();
  if (!problemId || !code.trim()) {
    setLastEvent("Select a problem and enter code.");
    return;
  }
  const payload = {
    type: "run",
    problem_id: problemId,
    language,
    code,
  };
  roomSocket.send(JSON.stringify(payload));
  log("WS /rooms SEND", payload);
  setLastEvent("Running sample testcases...");
});

$("submitForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!roomSocket || roomSocket.readyState !== WebSocket.OPEN) {
    setLastEvent("Not connected to room WebSocket.");
    return;
  }
  const problemId = $("problemSelect").value;
  const language = $("languageSelect").value;
  const code = getCodeValue();
  if (!problemId || !code.trim()) {
    setLastEvent("Select a problem and enter code.");
    return;
  }

  const payload = {
    type: "submit",
    problem_id: problemId,
    language,
    code,
  };
  roomSocket.send(JSON.stringify(payload));
  log("WS /rooms SEND", payload);
  setLastEvent("Submission sent, waiting for judge...");
});

$("chatForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!roomSocket || roomSocket.readyState !== WebSocket.OPEN) {
    setLastEvent("Not connected to room WebSocket.");
    return;
  }
  const msg = $("chatInput").value.trim();
  if (!msg) return;
  const payload = { type: "chat", message: msg };
  roomSocket.send(JSON.stringify(payload));
  log("WS /rooms SEND", payload);
  $("chatInput").value = "";
});

$("leaveRoomBtn").addEventListener("click", () => {
  stopTimer();
  if (roomSocket) {
    roomSocket.close(1000, "User left room");
  }
  showSection("matchmakingSection");
  setStatus(`Logged in as ${currentUser?.username} (${currentUser?.userid})`);
});

$("clearLogBtn").addEventListener("click", () => {
  $("log").textContent = "";
});
