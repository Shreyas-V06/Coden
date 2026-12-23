/* CODEN client. Endpoints, payloads and socket handling follow the original test client. */
const API_BASE = window.CODEN_CONFIG.BACKEND_URL.trim().replace(/\/+$/, "");

let authToken = null;
let adminToken = null;
let currentUser = null;
let mmSocket = null;
let roomSocket = null;
let roomState = null;
let timerInterval = null;
let currentProblemIndex = 0;
let codeEditor = null;

// UI state
let match = null;            // { roomId, token, over, leaving, before: {userid: rating} }
let pending = null;          // { kind: "run"|"submit", timer }
let calculatingResults = false;
let matchStarting = false;
let clockOffsetSec = 0;      // server_time - client_time (in seconds)
let playDurationSec = 600;   // default 10 minutes
let queueTimer = null;

const serverNow = () => Date.now() / 1000 + clockOffsetSec;
let unread = 0;
const names = new Map();     // userid -> username
const nameRequests = new Map();
const drafts = new Map();    // "problem|language" -> code
const solved = new Set();
let draftKey = "";

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function getHttpBase() {
  return API_BASE;
}

function getWsBase() {
  const http = getHttpBase();
  if (http.startsWith("https://")) return "wss://" + http.slice(8);
  if (http.startsWith("http://")) return "ws://" + http.slice(7);
  return http;
}

function decodeJwt(token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(part), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function api(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${getHttpBase()}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty or non-JSON body */ }
  return { res, data };
}

// ---------- NAMES & MESSAGES ----------
function nameOf(id) {
  if (!id) return "-";
  if (id === currentUser?.userid) return currentUser.username;
  return names.get(id) || "Opponent";
}

/** Replace any internal user id inside server text with the player's username. */
function humanize(text) {
  let out = String(text);
  const ids = new Set([...names.keys(), currentUser?.userid, roomState?.player1, roomState?.player2]);
  ids.forEach((id) => { if (id) out = out.split(String(id)).join(nameOf(id)); });
  return out;
}

function errorText(data, fallback) {
  const d = data?.detail ?? data?.message ?? data?.error;
  if (Array.isArray(d)) return d.map((x) => (x.msg ? `${(x.loc || []).slice(-1)[0] ?? "Input"}: ${x.msg}` : String(x))).join(". ");
  if (typeof d === "string") return humanize(d);
  return fallback;
}

const unreachable = "Can't reach the server. Check your connection and try again.";

async function fetchProfile(userId) {
  const { res, data } = await api(`/api/profile/${encodeURIComponent(userId)}`);
  if (!res.ok || !data.profile) return null;
  if (data.profile.username) names.set(userId, data.profile.username);
  return data.profile;
}

function learnName(userId) {
  if (!userId || userId === currentUser?.userid || names.has(userId) || nameRequests.has(userId)) return;
  const request = fetchProfile(userId)
    .catch(() => null)
    .then(() => { nameRequests.delete(userId); refreshNames(); });
  nameRequests.set(userId, request);
}

function toast(message, kind = "info") {
  const node = el("div", `toast ${kind}`, message);
  if (kind === "error") node.setAttribute("role", "alert");
  $("toasts").appendChild(node);
  while ($("toasts").children.length > 4) $("toasts").firstChild.remove();
  setTimeout(() => node.remove(), kind === "error" ? 7000 : 4500);
}

function confirmAction(text, yesLabel) {
  const dialog = $("confirmDialog");
  $("confirmText").textContent = text;
  $("confirmYes").textContent = yesLabel;
  dialog.showModal();
  return new Promise((resolve) => {
    const done = (value) => { dialog.close(); resolve(value); };
    $("confirmYes").onclick = () => done(true);
    $("confirmNo").onclick = () => done(false);
    dialog.oncancel = () => resolve(false);
  });
}

// ---------- NAVIGATION & THEME ----------
function showView(view) {
  document.body.dataset.view = view;
  $("navPlay").toggleAttribute("aria-current", false);
  $("navAbout").toggleAttribute("aria-current", false);
  if (["lobby", "arena", "auth"].includes(view)) $("navPlay").setAttribute("aria-current", "page");
  if (view === "about") $("navAbout").setAttribute("aria-current", "page");
  $("logoutBtn").hidden = !authToken || view === "arena";
  $("navAdmin").hidden = !adminToken;
  $("navPlay").textContent = match && !match.over ? "Return to match" : "Play";
  if (view === "arena") requestAnimationFrame(ensureCodeEditor);
}

function route() {
  const hash = location.hash.slice(1);
  if (hash === "about") return showView("about");
  if (hash === "admin") return showView(adminToken ? "admin" : "auth");
  if (hash === "play" || hash === "register") {
    if (hash === "register" && !authToken) selectTab("authTabs", "register");
    return showView(match ? "arena" : authToken ? "lobby" : "auth");
  }
  showView("home");
}

function go(hash) {
  if (location.hash === `#${hash}`) route();
  else location.hash = hash;
}

function selectTab(listId, name) {
  const list = $(listId);
  list.querySelectorAll("[role=tab]").forEach((tab) => tab.setAttribute("aria-selected", tab.dataset.tab === name));
  list.parentNode.querySelectorAll(":scope > [data-panel]").forEach((panel) => (panel.hidden = panel.dataset.panel !== name));
  if (listId === "leftTabs" && name === "chat") {
    unread = 0;
    $("chatBadge").hidden = true;
    const list = $("chatMessages");
    if (list) list.scrollTop = list.scrollHeight;
  }
}

["authTabs", "leftTabs"].forEach((id) => {
  $(id).addEventListener("click", (e) => {
    const tab = e.target.closest("[role=tab]");
    if (!tab) return;
    $("authMsg").textContent = "";
    selectTab(id, tab.dataset.tab);
  });
});

$("themeBtn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("coden-theme", next); } catch { /* storage blocked */ }
});

const menuButtons = [...$("titleMenu").querySelectorAll("button")];
let menuIndex = 0;
function highlightMenu(i) {
  menuIndex = (i + menuButtons.length) % menuButtons.length;
  menuButtons.forEach((b, n) => b.classList.toggle("active", n === menuIndex));
}
menuButtons.forEach((button, n) => {
  button.addEventListener("click", () => go(button.dataset.go));
  button.addEventListener("pointerenter", () => highlightMenu(n));
  button.addEventListener("focus", () => highlightMenu(n));
});
highlightMenu(0);
addEventListener("keydown", (e) => {
  if (document.body.dataset.view !== "home" || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  e.preventDefault();
  highlightMenu(menuIndex + (e.key === "ArrowDown" ? 1 : -1));
  menuButtons[menuIndex].focus();
});

$("logoImg").addEventListener("error", (e) => { e.target.parentNode.classList.add("fallback"); e.target.remove(); });
if ($("logoImg")?.complete && !$("logoImg").naturalWidth) { $("logoImg").parentNode.classList.add("fallback"); $("logoImg").remove(); }

// ---------- AUTH ----------
async function withBusy(form, task) {
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  $("authMsg").textContent = "";
  try { await task(); }
  catch { $("authMsg").textContent = unreachable; }
  finally { button.disabled = false; }
}

$("registerForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const body = {
    username: $("regUsername").value.trim(),
    email: $("regEmail").value.trim(),
    password: $("regPassword").value,
  };
  withBusy(e.target, async () => {
    const { res, data } = await api("/api/register", { method: "POST", body });
    if (res.ok && data.success !== false) {
      e.target.reset();
      $("loginUsername").value = body.username;
      selectTab("authTabs", "login");
      $("loginPassword").focus();
      toast("Account created. Sign in to play.");
    } else {
      $("authMsg").textContent = errorText(data, "Couldn't create the account. Try a different username or email.");
    }
  });
});

const ACTIVE_MATCH_KEY = "coden-active-match";
const AUTH_TOKEN_KEY = "coden-auth-token";

function saveAuthToken(token) {
  try {
    if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
    else localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch { /* storage blocked */ }
}

function saveActiveMatch() {
  if (!match || match.over || !currentUser?.userid) return;
  try {
    localStorage.setItem(ACTIVE_MATCH_KEY, JSON.stringify({
      roomId: match.roomId,
      token: match.token,
      userId: currentUser.userid,
      before: match.before || {},
    }));
  } catch { /* storage blocked */ }
}

function clearActiveMatch() {
  try { localStorage.removeItem(ACTIVE_MATCH_KEY); } catch { /* storage blocked */ }
}

function tryResumeMatch() {
  if (!currentUser?.userid) return false;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(ACTIVE_MATCH_KEY) || "null"); } catch { return false; }
  if (!saved || saved.userId !== currentUser.userid || !saved.roomId || !saved.token) return false;
  const payload = decodeJwt(saved.token);
  if (payload?.exp && payload.exp * 1000 <= Date.now()) { clearActiveMatch(); return false; }
  connectToRoom(saved.roomId, saved.token, saved.before || {});
  toast("Reconnected to your active match.");
  return true;
}

$("loginForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const body = { username: $("loginUsername").value.trim(), password: $("loginPassword").value };
  withBusy(e.target, async () => {
    const { data } = await api("/api/login", { method: "POST", body });
    if (data.success && data.token) {
      authToken = data.token;
      saveAuthToken(authToken);
      currentUser = decodeJwt(data.token);
      names.set(currentUser?.userid, currentUser?.username);
      $("meUsername").textContent = currentUser?.username ?? "-";
      $("meScore").textContent = currentUser?.score ?? 0;
      $("loginPassword").value = "";
      if (!tryResumeMatch()) go("play");
    } else {
      $("authMsg").textContent = errorText(data, "Wrong username or password.");
    }
  });
});

$("logoutBtn").addEventListener("click", () => {
  stopQueue("Ready when you are.");
  closeRoom();
  saveAuthToken(null);
  authToken = null;
  currentUser = null;
  names.clear();
  $("profileOutput").replaceChildren();
  $("customRoomStatus").textContent = "";
  go("home");
  showView(document.body.dataset.view);
  toast("Logged out.");
});

// ---------- ADMIN ----------
$("adminLoginForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const body = { username: $("adminUsername").value.trim(), password: $("adminPassword").value };
  withBusy(e.target, async () => {
    const { res, data } = await api("/api/admin/login", { method: "POST", body });
    if (res.ok && data.success && data.token) {
      adminToken = data.token;
      $("adminUserLabel").textContent = decodeJwt(data.token)?.username ?? body.username;
      $("adminPassword").value = "";
      go("admin");
      await loadAdminProblems();
    } else {
      $("authMsg").textContent = errorText(data, "Wrong admin username or password.");
    }
  });
});

$("adminLogoutBtn").addEventListener("click", () => {
  adminToken = null;
  resetAdminForm();
  go("home");
});

const titleOf = (statement) => (statement || "").split("\n").map((l) => l.replace(/^#+\s*|\*\*/g, "").trim()).find(Boolean) || "Untitled";

async function loadAdminProblems() {
  if (!adminToken) return;
  const list = $("adminProblemsList");
  try {
    const { res, data } = await api("/api/problems", { token: adminToken });
    list.replaceChildren();
    if (!res.ok || !Array.isArray(data.problems) || !data.problems.length) {
      list.textContent = res.ok ? "No problems yet. Add the first one with the form." : errorText(data, "Couldn't load problems.");
      return;
    }
    for (const prob of data.problems) {
      const row = el("div", "admin-row");
      const info = el("div");
      info.append(el("strong", "", titleOf(prob.problem_statement)), el("small", "", `${prob.difficulty}, weight ${prob.weight}, ID ${prob.problem_id}`));
      const editBtn = el("button", "btn small", "Edit");
      editBtn.type = "button";
      editBtn.onclick = () => startEditProblem(prob);
      const delBtn = el("button", "btn small", "Delete");
      delBtn.type = "button";
      delBtn.onclick = () => deleteAdminProblem(prob);
      row.append(info, editBtn, delBtn);
      list.appendChild(row);
    }
  } catch {
    list.textContent = unreachable;
  }
}

function startEditProblem(prob) {
  $("adminEditProblemId").value = prob.problem_id;
  $("adminFormTitle").textContent = `Edit: ${titleOf(prob.problem_statement)}`;
  $("adminSaveBtn").textContent = "Save changes";
  $("adminCancelEditBtn").hidden = false;
  $("adminDifficulty").value = prob.difficulty;
  $("adminWeight").value = prob.weight;
  $("adminStatement").value = prob.problem_statement || "";
  $("adminTcIn").value = JSON.stringify(prob.testcase_input || [], null, 2);
  $("adminTcOut").value = JSON.stringify(prob.testcase_output || [], null, 2);
  $("adminSampleIn").value = JSON.stringify(prob.sample_input || [], null, 2);
  $("adminSampleOut").value = JSON.stringify(prob.sample_output || [], null, 2);
  $("adminOutput").textContent = "";
  $("adminProblemForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function resetAdminForm() {
  $("adminEditProblemId").value = "";
  $("adminFormTitle").textContent = "Add problem";
  $("adminSaveBtn").textContent = "Add problem";
  $("adminCancelEditBtn").hidden = true;
  $("adminProblemForm").reset();
  $("adminWeight").value = "1.0";
  $("adminOutput").textContent = "";
}

$("adminCancelEditBtn").addEventListener("click", resetAdminForm);
$("adminRefreshBtn").addEventListener("click", loadAdminProblems);

async function deleteAdminProblem(prob) {
  if (!adminToken || !(await confirmAction(`Delete "${titleOf(prob.problem_statement)}"? This can't be undone.`, "Delete problem"))) return;
  try {
    const { res, data } = await api(`/api/problems/${encodeURIComponent(prob.problem_id)}`, { method: "DELETE", token: adminToken });
    toast(res.ok ? "Problem deleted." : errorText(data, "Couldn't delete the problem."), res.ok ? "info" : "error");
    await loadAdminProblems();
  } catch {
    toast(unreachable, "error");
  }
}

$("adminProblemForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!adminToken) return;
  const out = $("adminOutput");
  out.textContent = "";
  const parse = (id, label, optional) => {
    const raw = $(id).value.trim();
    if (!raw && optional) return [];
    try { return JSON.parse(raw); }
    catch { throw new Error(`${label} isn't valid JSON. Use a form like ["1 2", "3 4"].`); }
  };
  let body;
  try {
    body = {
      difficulty: $("adminDifficulty").value,
      weight: parseFloat($("adminWeight").value),
      problem_statement: $("adminStatement").value,
      testcase_input: parse("adminTcIn", "Test inputs"),
      testcase_output: parse("adminTcOut", "Test outputs"),
      sample_input: parse("adminSampleIn", "Sample inputs", true),
      sample_output: parse("adminSampleOut", "Sample outputs", true),
    };
  } catch (err) {
    out.textContent = err.message;
    return;
  }
  const editId = $("adminEditProblemId").value.trim();
  try {
    const { res, data } = await api(editId ? `/api/problems/${encodeURIComponent(editId)}` : "/api/problems", {
      method: editId ? "PATCH" : "POST",
      token: adminToken,
      body,
    });
    if (res.ok) {
      resetAdminForm();
      toast(editId ? "Changes saved." : "Problem added.");
      await loadAdminProblems();
    } else {
      out.textContent = errorText(data, "Couldn't save the problem.");
    }
  } catch {
    out.textContent = unreachable;
  }
});

// ---------- MATCHMAKING ----------
function setQueue(state, text) {
  $("queueBox").dataset.state = state;
  $("queueStatus").textContent = text;
  $("joinQueueBtn").disabled = state === "searching";
  $("leaveQueueBtn").disabled = state !== "searching";
  clearInterval(queueTimer);
  $("queueTime").textContent = "";
  if (state !== "searching") return;
  const started = Date.now();
  const tick = () => {
    const s = Math.floor((Date.now() - started) / 1000);
    $("queueTime").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  tick();
  queueTimer = setInterval(tick, 1000);
}

function stopQueue(message) {
  const ws = mmSocket;
  mmSocket = null;
  if (ws) ws.close(1000, "User left queue");
  setQueue("idle", message);
}

$("joinQueueBtn").addEventListener("click", () => {
  if (!authToken || mmSocket) return;
  const ws = new WebSocket(`${getWsBase()}/matchmaking?token=${encodeURIComponent(authToken)}`);
  mmSocket = ws;
  setQueue("searching", "Connecting to matchmaking");

  ws.onopen = () => {
    if (mmSocket === ws) $("queueStatus").textContent = "Searching for an opponent";
  };

  ws.onmessage = (event) => {
    if (mmSocket !== ws) return;
    let data;
    try { data = JSON.parse(event.data); } catch { data = event.data; }

    if (data && data.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }
    if (data && data.status === "success" && data.token && data.room_id) {
      mmSocket = null;
      setQueue("idle", "Ready when you are.");
      toast("Opponent found.");
      connectToRoom(data.room_id, data.token);
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, "Matched");
      return;
    }
    if (data && data.status === "error") {
      const message = errorText(data, "Matchmaking failed. Try again.");
      toast(message, "error");
      $("queueStatus").textContent = message;
    }
  };

  ws.onclose = (event) => {
    if (mmSocket !== ws) return;
    mmSocket = null;
    const why = event.reason ? humanize(event.reason) : "The connection to matchmaking closed.";
    setQueue("idle", why);
    toast(why, "error");
  };
});

$("leaveQueueBtn").addEventListener("click", () => stopQueue("You left the queue."));

// ---------- CUSTOM ROOMS ----------
async function openCustomRoom(path, failText) {
  if (!authToken) return;
  const status = $("customRoomStatus");
  status.textContent = "";
  try {
    const { res, data } = await api(path, { method: "POST", token: authToken });
    if (res.ok && data.success && data.token && data.room_id) {
      stopQueue("Ready when you are.");
      connectToRoom(data.room_id, data.token);
    } else {
      status.textContent = errorText(data, failText);
    }
  } catch {
    status.textContent = unreachable;
  }
}

$("createCustomRoomBtn").addEventListener("click", () => openCustomRoom("/api/rooms/custom", "Couldn't create a room. Try again."));

$("joinRoomForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const roomId = $("customRoomIdInput").value.trim();
  if (!roomId) {
    $("customRoomStatus").textContent = "Enter a room code to join.";
    return;
  }
  openCustomRoom(`/api/rooms/custom/${encodeURIComponent(roomId)}/join`, "Couldn't join. Check the room code.");
});

async function copyText(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); }
  catch { toast("Copying is blocked here. Select the text and copy it.", "error"); }
}

// ---------- PROFILE ----------
const HIDDEN_PROFILE_KEYS = /(^|_)(id|userid|user_id|password|hash|token)$/i;
const LABELS = { score: "Rating", username: "Username", email: "Email" };

function renderProfile(profile, mine) {
  const out = $("profileOutput");
  const list = el("dl", "stats");
  Object.entries(profile).forEach(([key, value]) => {
    if (HIDDEN_PROFILE_KEYS.test(key) || /password/i.test(key) || value === null || typeof value === "object") return;
    const label = LABELS[key] || key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
    list.append(el("dt", "", label), el("dd", "", String(value)));
  });
  out.replaceChildren(list);
  if (mine && currentUser?.userid) {
    const copy = el("button", "btn small ghost", "Copy my player ID");
    copy.type = "button";
    copy.onclick = () => copyText(currentUser.userid, "Player ID copied.");
    out.appendChild(copy);
  }
}

$("viewMyProfileBtn").addEventListener("click", async () => {
  if (!authToken) return;
  try {
    const { res, data } = await api("/api/profile", { token: authToken });
    if (res.ok && data.success && data.profile) {
      $("meScore").textContent = data.profile.score ?? 0;
      renderProfile(data.profile, true);
    } else {
      $("profileOutput").textContent = errorText(data, "Couldn't load your profile.");
    }
  } catch {
    $("profileOutput").textContent = unreachable;
  }
});

$("lookupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const userId = $("lookupUserIdInput").value.trim();
  if (!userId) {
    $("profileOutput").textContent = "Enter a player ID to look up.";
    return;
  }
  try {
    const profile = await fetchProfile(userId);
    if (profile) renderProfile(profile, false);
    else $("profileOutput").textContent = "No player found with that ID.";
  } catch {
    $("profileOutput").textContent = unreachable;
  }
});

["p1Name", "p2Name"].forEach((id, i) => {
  $(id).addEventListener("click", async () => {
    const userId = i === 0 ? roomState?.player1 : roomState?.player2;
    if (!userId) return;
    try {
      const profile = await fetchProfile(userId);
      if (profile) toast(`${profile.username ?? nameOf(userId)}: rating ${profile.score ?? "unknown"}`);
    } catch {
      toast(unreachable, "error");
    }
  });
});

// ---------- EDITOR ----------
function getEditorMode(lang) {
  const map = { python: "python", cpp: "text/x-c++src", c: "text/x-csrc", java: "text/x-java", javascript: "javascript" };
  return map[lang] || "python";
}

function setEditorLocked(locked) {
  $("codeInput").readOnly = locked;
  if (codeEditor) codeEditor.setOption("readOnly", locked ? "nocursor" : false);
}

function ensureCodeEditor() {
  if (codeEditor) {
    setEditorLocked(matchStarting || calculatingResults || !!match?.over);
    codeEditor.refresh();
    return;
  }
  if (typeof CodeMirror === "undefined") return;
  codeEditor = CodeMirror.fromTextArea($("codeInput"), {
    mode: getEditorMode($("languageSelect").value),
    lineNumbers: true,
    autoCloseBrackets: true,
    matchBrackets: true,
    readOnly: matchStarting || calculatingResults || !!match?.over ? "nocursor" : false,
    indentUnit: 4,
    tabSize: 4,
    indentWithTabs: false,
    extraKeys: {
      Tab: (cm) => cm.replaceSelection("    ", "end"),
      "Ctrl-Enter": () => sendCode("submit"),
      "Cmd-Enter": () => sendCode("submit"),
      "Ctrl-'": () => sendCode("run"),
      "Cmd-'": () => sendCode("run"),
    },
  });
}

function getCodeValue() {
  return codeEditor ? codeEditor.getValue() : $("codeInput").value;
}

function setCodeValue(code) {
  if (codeEditor) codeEditor.setValue(code);
  else $("codeInput").value = code;
}

/** Keep a separate draft for every problem and language during a match. */
function switchDraft() {
  const key = `${$("problemSelect").value}|${$("languageSelect").value}`;
  if (key === draftKey || !$("problemSelect").value) return;
  if (draftKey) {
    drafts.set(draftKey, getCodeValue());
    setCodeValue(drafts.get(key) || "");
  }
  draftKey = key;
}

$("languageSelect").addEventListener("change", () => {
  if (codeEditor) codeEditor.setOption("mode", getEditorMode($("languageSelect").value));
  switchDraft();
});

$("problemSelect").addEventListener("change", () => {
  currentProblemIndex = $("problemSelect").selectedIndex;
  renderActiveProblem();
});

$("formatBtn").addEventListener("click", () => {
  if (!codeEditor) return;
  codeEditor.operation(() => {
    for (let i = 0; i < codeEditor.lineCount(); i++) codeEditor.indentLine(i, "smart");
  });
});

// ---------- RESULTS PANEL ----------
function problemLabel(problemId) {
  const problems = roomState?.problems || [];
  const i = problems.findIndex((p) => p.problem_id === problemId);
  return i < 0 ? "" : `Problem ${i + 1}: ${titleOf(problems[i].problem_statement)}`;
}

function verdictCard(kind, title, subtitle) {
  const icons = { accepted: "✓", wrong: "✕", error: "!", pending: "◇", neutral: "◆" };
  const card = el("div", `verdict ${kind}`);
  const words = el("div");
  words.append(el("strong", "", title));
  if (subtitle) words.append(el("span", "", subtitle));
  card.append(el("i", "", icons[kind]), words);
  return card;
}

function showResult(...nodes) {
  $("lastEvent").replaceChildren(...nodes);
  $("lastEvent").scrollTop = 0;
}

function showHint() {
  showResult(el("p", "empty", "Run the samples to check your code, or submit it to be judged. Ctrl or ⌘ + Enter submits."));
}

function field(label, value) {
  const box = el("div", "field");
  const text = typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
  box.append(el("span", "", label), el("pre", "", humanize(text)));
  return box;
}

const first = (obj, keys) => keys.map((k) => [k, obj[k]]).find(([, v]) => v !== undefined && v !== null && v !== "") || [null, undefined];

/**
 * Turn a run/submit message into a verdict. Only type, player_id and current_score are
 * confirmed by the original client; the other field names below are tolerant guesses.
 */
function readVerdict(data, scoreRose) {
  const used = new Set(["type", "player_id", "current_score", "problem_id", "room_id", "token", "language", "code"]);
  const take = (keys) => { const [k, v] = first(data, keys); if (k) used.add(k); return v; };

  const results = take(["results", "test_results", "testcases", "cases"]);
  const cases = Array.isArray(results) ? results : [];
  let passed = take(["passed", "passed_testcases", "testcases_passed", "passed_count"]);
  let total = take(["total", "total_testcases", "testcases_total", "total_count"]);
  const casePassed = (c) => c.passed ?? c.success ?? (/pass|accept|^ac$/i.test(c.status ?? c.verdict ?? "") || undefined);
  if (typeof passed !== "number" && cases.length && cases.every((c) => casePassed(c) !== undefined)) {
    passed = cases.filter((c) => casePassed(c)).length;
    total = cases.length;
  }

  let word = take(["verdict"]);
  if (word === undefined && typeof data.result === "string") word = take(["result"]);
  if (word === undefined && typeof data.status === "string") word = take(["status"]);
  const w = String(word ?? "");

  let kind = "neutral";
  if (/_error$/.test(data.type) || /error|time.?limit|memory|compil|runtime|^(tle|mle|re|ce)$/i.test(w)) kind = "error";
  else if (/wrong|fail|reject|partial|^wa$/i.test(w) || data.passed === false) kind = "wrong";
  else if (typeof passed === "number" && typeof total === "number") kind = passed === total && total > 0 ? "accepted" : "wrong";
  else if (/accept|passed|^ac$/i.test(w) || data.passed === true || scoreRose) kind = "accepted";

  const submit = String(data.type).startsWith("submit");
  const title =
    kind === "accepted" ? (submit ? "Accepted" : "Samples passed")
    : kind === "wrong" ? "Wrong answer"
    : kind === "error" ? (w && !/^error$/i.test(w) ? w.replace(/_/g, " ") : submit ? "Submission error" : "Run error")
    : submit ? "Submission judged" : "Run finished";
  const count = typeof passed === "number" && typeof total === "number" ? `${passed} of ${total} test cases passed` : "";
  return { kind, title, count, cases, casePassed, rest: Object.entries(data).filter(([k, v]) => !used.has(k) && v !== "" && v !== null) };
}

function renderVerdict(data, scoreRose, problemId) {
  const v = readVerdict(data, scoreRose);
  const nodes = [verdictCard(v.kind, v.title, [problemLabel(problemId), v.count].filter(Boolean).join(". "))];
  v.cases.forEach((c, i) => {
    const ok = v.casePassed(c);
    const box = el("details", `case ${ok === false ? "fail" : ""}`);
    box.open = ok === false || v.cases.length === 1;
    box.append(el("summary", "", `${ok === true ? "✓" : ok === false ? "✕" : "◆"} Test case ${i + 1}`));
    const body = el("div");
    Object.entries(typeof c === "object" && c ? c : { output: c }).forEach(([k, val]) => {
      if (!["passed", "success", "id"].includes(k)) body.append(field(k.replace(/_/g, " "), val));
    });
    box.append(body);
    nodes.push(box);
  });
  v.rest.forEach(([k, val]) => nodes.push(field(k.replace(/_/g, " "), val)));
  showResult(...nodes);
  return v;
}

function finishPending() {
  if (pending) clearTimeout(pending.timer);
  const was = pending;
  pending = null;
  setJudgeButtons();
  return was;
}

function setJudgeButtons() {
  const open = roomSocket && roomSocket.readyState === WebSocket.OPEN && match && !match.over && !calculatingResults;
  const canJudge = open && !matchStarting;
  $("runBtn").disabled = !canJudge || !!pending;
  $("submitBtn").disabled = !canJudge || !!pending;
  $("chatForm").querySelector("button").disabled = !open;
}

function showStartingCountdown(secondsLeft) {
  matchStarting = true;
  setEditorLocked(true);
  const overlay = $("startingOverlay");
  if (overlay) overlay.hidden = false;
  const count = $("startingCountdown");
  if (count) count.textContent = String(Math.max(1, secondsLeft));
  $("roomStatus").textContent = "Starting soon";
  setJudgeButtons();
}

function hideStartingCountdown() {
  matchStarting = false;
  const overlay = $("startingOverlay");
  if (overlay) overlay.hidden = true;
  if (!calculatingResults) setEditorLocked(false);
  setJudgeButtons();
}

function showCalculatingResults() {
  if (!match || match.over) return;
  hideStartingCountdown();
  calculatingResults = true;
  setEditorLocked(true);
  finishPending();
  $("calculatingOverlay").hidden = false;
  $("roomStatus").textContent = "Calculating results";
  setJudgeButtons();
}

function hideCalculatingResults() {
  calculatingResults = false;
  const overlay = $("calculatingOverlay");
  if (overlay) overlay.hidden = true;
  if (!matchStarting) setEditorLocked(false);
  setJudgeButtons();
}

function sendCode(kind) {
  if (!roomSocket || roomSocket.readyState !== WebSocket.OPEN || match?.over || matchStarting || calculatingResults || pending) return;
  const problemId = $("problemSelect").value;
  const language = $("languageSelect").value;
  const code = getCodeValue();
  if (!problemId || !code.trim()) {
    showResult(verdictCard("neutral", "Nothing to send yet", "Pick a problem and write some code first."));
    return;
  }
  roomSocket.send(JSON.stringify({ type: kind, problem_id: problemId, language, code }));
  pending = {
    kind,
    problemId,
    timer: setTimeout(() => {
      finishPending();
      showResult(verdictCard("error", "No response from the judge", "Wait a moment, then try again."));
    }, 45000),
  };
  setJudgeButtons();
  showResult(verdictCard("pending", kind === "run" ? "Running samples" : "Judging your submission", problemLabel(problemId)));
}

$("runBtn").addEventListener("click", () => sendCode("run"));
$("submitForm").addEventListener("submit", (e) => { e.preventDefault(); sendCode("submit"); });

// ---------- ROOM ----------
function stopTimer() {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
  $("timeRemaining").classList.remove("low");
}

function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function startTimer(endsAtUnix, startsAtUnix, serverTimeUnix) {
  stopTimer();
  if (!endsAtUnix) { $("timeRemaining").textContent = "-"; return; }
  if (typeof serverTimeUnix === "number" && Number.isFinite(serverTimeUnix)) {
    clockOffsetSec = serverTimeUnix - Date.now() / 1000;
  }
  const startsAt = typeof startsAtUnix === "number" && startsAtUnix > 0
    ? startsAtUnix
    : endsAtUnix - playDurationSec;

  const update = () => {
    const now = serverNow();
    if (now < startsAt) {
      const waitSecs = Math.ceil(startsAt - now);
      $("timeRemaining").textContent = formatClock(playDurationSec);
      $("timeRemaining").classList.remove("low");
      showStartingCountdown(waitSecs);
      return;
    }

    if (matchStarting) {
      hideStartingCountdown();
      setRoomStatus(roomState?.status || "LIVE");
    }

    const rawRemaining = endsAtUnix - now;
    const remaining = Math.min(playDurationSec, Math.max(0, Math.ceil(rawRemaining)));
    $("timeRemaining").textContent = formatClock(remaining);
    $("timeRemaining").classList.toggle("low", remaining > 0 && remaining <= 60);
    if (rawRemaining <= 0) {
      stopTimer();
      showCalculatingResults();
    }
  };
  timerInterval = setInterval(update, 250);
  update();
}

const STATUS_TEXT = { CONNECTING: "Connecting", WAITING: "Waiting for opponent", GAME_OVER: "Match over", OPPONENT_TIMEOUT: "Opponent timed out" };

function setRoomStatus(status) {
  const raw = status ?? "-";
  $("roomStatus").textContent = STATUS_TEXT[raw] || String(raw).replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
  $("waitBanner").hidden = !/^waiting/i.test(raw);
}

function refreshNames() {
  if (!roomState) return;
  [["p1", roomState.player1], ["p2", roomState.player2]].forEach(([slot, id]) => {
    $(`${slot}Name`).textContent = nameOf(id);
    $(`${slot}Box`).classList.toggle("me", id === currentUser?.userid);
  });
  if (Array.isArray(roomState.messages)) renderChatHistory(roomState.messages);
}

/** Remember both ratings at match start so the change can be shown at the end. */
function snapshotRatings() {
  if (!match) return;
  const current = match;
  [roomState.player1, roomState.player2].forEach((id) => {
    if (!id || current.before[id] !== undefined) return;
    current.before[id] = null;
    fetchProfile(id)
      .then((p) => { if (p && typeof p.score === "number") current.before[id] = p.score; refreshNames(); })
      .catch(() => {});
  });
}

function renderRoom(data) {
  roomState = data;
  $("roomId").textContent = data.room_id ?? "-";
  setRoomStatus(data.status);
  learnName(data.player1);
  learnName(data.player2);
  $("p1Score").textContent = data.scores?.[data.player1] ?? 0;
  $("p2Score").textContent = data.scores?.[data.player2] ?? 0;
  snapshotRatings();
  if (typeof data.play_duration === "number" && data.play_duration > 0) {
    playDurationSec = data.play_duration;
  }
  if (data.ends_at) startTimer(data.ends_at, data.starts_at, data.server_time);

  const problems = Array.isArray(data.problems) ? data.problems : [];
  const select = $("problemSelect");
  const prevSelected = select.value;
  select.replaceChildren();
  problems.forEach((prob, i) => {
    const opt = el("option", "", `${i + 1}. ${titleOf(prob.problem_statement)}`);
    opt.value = prob.problem_id;
    select.appendChild(opt);
  });
  const idx = problems.findIndex((p) => p.problem_id === prevSelected);
  currentProblemIndex = idx >= 0 ? idx : 0;
  renderActiveProblem();
  refreshNames();
}

function chatLine(entry) {
  const senderId = entry?.sender_id ?? entry?.user_id ?? "";
  const message = entry?.message ?? entry?.text ?? "";
  const mine = Boolean(senderId && senderId === currentUser?.userid);
  const item = el("li", mine ? "mine" : "");
  item.append(el("b", "", mine ? "You" : nameOf(senderId)), document.createTextNode(humanize(message)));
  return item;
}

function renderChatHistory(messages) {
  const list = $("chatMessages");
  if (!list) return;
  const items = Array.isArray(messages) ? messages : [];
  list.replaceChildren(...(items.length ? items.map(chatLine) : [el("li", "empty", "No messages yet.")]));
  list.scrollTop = list.scrollHeight;
}

function appendChatMessage(entry) {
  if (!entry || typeof entry !== "object") return;
  const senderId = entry.sender_id ?? entry.user_id ?? "";
  learnName(senderId);
  if (roomState) {
    const history = Array.isArray(roomState.messages) ? roomState.messages : [];
    roomState.messages = [...history, entry];
  }
  const list = $("chatMessages");
  if (!list) return;
  list.querySelector(".empty")?.remove();
  list.appendChild(chatLine(entry));
  list.scrollTop = list.scrollHeight;
  const chatPanel = document.querySelector('[data-panel="chat"]');
  if (senderId !== currentUser?.userid && chatPanel?.hidden) {
    unread += 1;
    $("chatBadge").textContent = unread;
    $("chatBadge").hidden = false;
  }
}

function renderMarkdown(mdText) {
  if (typeof marked !== "undefined" && typeof DOMPurify !== "undefined") {
    try { return DOMPurify.sanitize(marked.parse(mdText || "")); } catch { /* fall back to plain text */ }
  }
  const div = el("div");
  div.style.whiteSpace = "pre-wrap";
  div.textContent = mdText || "";
  return div.outerHTML;
}

function renderActiveProblem() {
  const problems = Array.isArray(roomState?.problems) ? roomState.problems : [];
  const nav = $("problemNav");
  const list = $("problemsList");
  nav.replaceChildren();
  list.replaceChildren();
  if (!problems.length) { list.textContent = "No problems loaded yet."; return; }

  currentProblemIndex = Math.max(0, Math.min(currentProblemIndex, problems.length - 1));
  const navButton = (label, target, className, disabled) => {
    const b = el("button", className, label);
    b.type = "button";
    b.disabled = disabled;
    b.onclick = () => { currentProblemIndex = target; renderActiveProblem(); };
    nav.appendChild(b);
  };
  navButton("‹", currentProblemIndex - 1, "", currentProblemIndex === 0);
  problems.forEach((p, i) => {
    const classes = [i === currentProblemIndex ? "active" : "", solved.has(p.problem_id) ? "solved" : ""].join(" ").trim();
    navButton(`${i + 1}. ${p.difficulty}`, i, classes, false);
  });
  navButton("›", currentProblemIndex + 1, "", currentProblemIndex === problems.length - 1);

  const prob = problems[currentProblemIndex];
  const difficulty = String(prob.difficulty ?? "");
  const body = el("div", "markdown-body");
  body.innerHTML = renderMarkdown(prob.problem_statement ?? "");
  list.append(el("p", "difficulty", `${difficulty.replace(/^./, (c) => c.toUpperCase())}, problem ${currentProblemIndex + 1} of ${problems.length}`), body);
  $("problemSelect").value = prob.problem_id;
  switchDraft();
}

function updateScore(playerId, newScore) {
  if (!roomState || newScore === null || newScore === undefined) return false;
  if (!roomState.scores) roomState.scores = {};
  const rose = newScore > (roomState.scores[playerId] ?? 0);
  roomState.scores[playerId] = newScore;
  if (playerId === roomState.player1) $("p1Score").textContent = newScore;
  if (playerId === roomState.player2) $("p2Score").textContent = newScore;
  return rose;
}

function closeRoom() {
  stopTimer();
  hideStartingCountdown();
  hideCalculatingResults();
  finishPending();
  clearActiveMatch();
  const ws = roomSocket;
  roomSocket = null;
  match = null;
  roomState = null;
  clockOffsetSec = 0;
  setEditorLocked(false);
  $("leaveRoomBtn").disabled = false;
  if (ws) ws.close(1000, "User left room");
  if ($("resultDialog").open) $("resultDialog").close();
}

function connectToRoom(roomId, roomToken, initialBefore = {}) {
  closeRoom();
  match = { roomId, token: roomToken, over: false, before: { ...initialBefore } };
  saveActiveMatch();
  drafts.clear();
  solved.clear();
  draftKey = "";
  unread = 0;
  currentProblemIndex = 0;
  setCodeValue("");
  $("roomId").textContent = roomId;
  setRoomStatus("CONNECTING");
  $("timeRemaining").textContent = "-";
  ["p1", "p2"].forEach((s) => { $(`${s}Name`).textContent = "-"; $(`${s}Score`).textContent = "0"; $(`${s}Box`).classList.remove("me"); });
  $("problemNav").replaceChildren();
  $("problemsList").textContent = "Waiting for the problems";
  $("problemSelect").replaceChildren();
  $("chatBadge").hidden = true;
  renderChatHistory([]);
  selectTab("leftTabs", "problem");
  showHint();
  go("play");
  openRoomSocket();
}

function openRoomSocket() {
  $("connBanner").hidden = true;
  const ws = new WebSocket(`${getWsBase()}/rooms?token=${encodeURIComponent(match.token)}`);
  roomSocket = ws;
  setJudgeButtons();

  ws.onopen = () => { if (roomSocket === ws) setJudgeButtons(); };

  ws.onmessage = (event) => {
    if (roomSocket !== ws) return;
    let data;
    try { data = JSON.parse(event.data); } catch { data = event.data; }
    if (!data || typeof data !== "object") return;

    if (data.type === "ping") {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pong" }));
      return;
    }
    if (data.type === "waiting") {
      setRoomStatus(data.status || "WAITING");
      $("waitBanner").hidden = false;
      return;
    }
    if (data.type === "chat") { appendChatMessage(data); return; }
    if (data.type === "chat_error") { toast(errorText(data, "Message couldn't be sent."), "error"); return; }

    // Initial room payload (sent on MATCH_STARTED / reconnect)
    if (data.room_id && data.player1 && data.player2 && data.problems) { renderRoom(data); return; }
    if (data.status === "ENDED" && match && !match.over) { showCalculatingResults(); return; }

    if (data.type === "submit") {
      const rose = updateScore(data.player_id, data.current_score);
      if (data.player_id !== currentUser?.userid) {
        toast(rose ? `${nameOf(data.player_id)} scored. Now ${data.current_score} points.` : `${nameOf(data.player_id)} made a submission.`);
        return;
      }
      const sent = finishPending();
      const problemId = data.problem_id || sent?.problemId;
      const v = renderVerdict(data, rose, problemId);
      if (v.kind === "accepted") { solved.add(problemId); renderActiveProblem(); }
      toast(v.title, v.kind === "accepted" || v.kind === "neutral" ? "info" : "error");
      return;
    }

    if (data.type === "submit_error" || data.type === "run_result" || data.type === "run_error") {
      const sent = finishPending();
      renderVerdict(data, false, data.problem_id || sent?.problemId);
      return;
    }

    if (data.type === "leave_ack") {
      if (match?.leaving) backToLobby();
      return;
    }

    if (data.type === "GAME_OVER" || data.type === "OPPONENT_TIMEOUT") {
      if (match?.leaving) { backToLobby(); return; }
      endMatch(data);
      return;
    }

    if (data.status === "error") {
      const message = errorText(data, "The room reported an error.");
      if (finishPending()) showResult(verdictCard("error", "Request failed", message));
      toast(message, "error");
    }
  };

  ws.onclose = (event) => {
    if (roomSocket !== ws) return;
    roomSocket = null;
    stopTimer();
    hideStartingCountdown();
    hideCalculatingResults();
    if (finishPending()) showResult(verdictCard("error", "Connection lost", "Your last request got no answer. Reconnect and send it again."));
    setJudgeButtons();
    if (match && !match.over) {
      if (event.reason && /ended|not found|unauthorized/i.test(event.reason)) {
        clearActiveMatch();
        toast(humanize(event.reason), "error");
        backToLobby();
        return;
      }
      $("connText").textContent = `Disconnected from the match${event.reason ? `: ${humanize(event.reason)}` : "."}`;
      $("connBanner").hidden = false;
      $("waitBanner").hidden = true;
      setRoomStatus("Disconnected");
    }
  };
}

$("reconnectBtn").addEventListener("click", () => {
  if (!match || roomSocket) return;
  setRoomStatus("CONNECTING");
  openRoomSocket();
});

$("copyRoomBtn").addEventListener("click", () => copyText($("roomId").textContent, "Room code copied."));

async function endMatch(data) {
  if (!match || match.over) return;
  const current = match;
  current.over = true;
  clearActiveMatch();
  stopTimer();
  hideCalculatingResults();
  finishPending();
  setJudgeButtons();
  setRoomStatus(data.type);
  $("connBanner").hidden = true;
  $("navPlay").textContent = "Play";

  const players = [roomState?.player1, roomState?.player2].filter(Boolean);
  const winner = data.winner || null;
  if (winner && winner !== currentUser?.userid && !names.has(winner)) await fetchProfile(winner).catch(() => {});
  if (match !== current) return;

  $("resultTitle").textContent = !winner ? "Draw" : winner === currentUser?.userid ? "Victory" : "Defeat";
  $("resultWinner").textContent = winner ? `${nameOf(winner)} wins the duel` : "Neither side takes the duel";
  const reason = data.reason ? humanize(data.reason).replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase()) : "";
  $("resultReason").textContent = reason || (data.type === "OPPONENT_TIMEOUT" ? "Opponent timed out" : "Match over");

  const draw = (after) => {
    const table = $("resultTable");
    const row = (cells, tag = "td") => { const tr = el("tr"); cells.forEach((c) => tr.append(el(tag, "", c))); return tr; };
    table.replaceChildren(row(["Player", "Match points", "ELO", "Change"], "th"));
    players.forEach((id) => {
      const eloEntry = data.elo?.[id];
      const matchPts = data.scores?.[id] ?? roomState?.scores?.[id] ?? 0;
      const before = typeof eloEntry?.old === "number" ? eloEntry.old : current.before[id];
      const now = typeof eloEntry?.new === "number" ? eloEntry.new : after[id];
      let change = "Updating";
      if (typeof eloEntry?.delta === "number") {
        const d = eloEntry.delta;
        change = d === 0 ? "No change" : `${d > 0 ? "▲ +" : "▼ −"}${Math.abs(d).toFixed(2)}`;
      } else if (now !== undefined) {
        const diff = typeof before === "number" && typeof now === "number" ? now - before : null;
        change = diff === null ? "Unavailable" : diff === 0 ? "No change yet" : `${diff > 0 ? "▲ +" : "▼ −"}${Math.abs(diff).toFixed(2)}`;
      }
      const tr = row([nameOf(id), String(matchPts), String(now ?? before ?? "-"), change]);
      if (id === winner) tr.className = "winner";
      table.appendChild(tr);
    });
  };
  draw({});
  if ($("confirmDialog").open) $("confirmNo").click();
  $("resultDialog").showModal();

  // Only poll profiles if the GAME_OVER payload didn't already include final ELO.
  if (data.elo && typeof data.elo[currentUser?.userid]?.new === "number") {
    $("meScore").textContent = data.elo[currentUser.userid].new;
    return;
  }

  // The server may update ratings a moment after the match ends, so check a few times.
  for (const wait of [700, 1800, 3500]) {
    await new Promise((r) => setTimeout(r, wait));
    if (match !== current) return;
    const after = {};
    await Promise.all(players.map(async (id) => {
      const p = await fetchProfile(id).catch(() => null);
      after[id] = typeof p?.score === "number" ? p.score : null;
    }));
    if (match !== current) return;
    draw(after);
    if (typeof after[currentUser?.userid] === "number") $("meScore").textContent = after[currentUser.userid];
    if (players.every((id) => after[id] !== current.before[id])) break;
  }
}

function backToLobby() {
  closeRoom();
  $("customRoomIdInput").value = "";
  go("play");
}

$("resultLobbyBtn").addEventListener("click", backToLobby);
$("resultStayBtn").addEventListener("click", () => $("resultDialog").close());

$("leaveRoomBtn").addEventListener("click", async () => {
  if (!match || match.over || !roomSocket || roomSocket.readyState !== WebSocket.OPEN) {
    backToLobby();
    return;
  }
  const confirmed = await confirmAction(
    "Leave this match? You will forfeit and your opponent will win.",
    "Forfeit & leave"
  );
  if (!confirmed) return;
  if (!match || match.over || !roomSocket || roomSocket.readyState !== WebSocket.OPEN) {
    backToLobby();
    return;
  }
  const current = match;
  current.leaving = true;
  $("leaveRoomBtn").disabled = true;
  stopTimer();
  finishPending();
  roomSocket.send(JSON.stringify({ type: "leave" }));
  setTimeout(() => {
    if (match === current) backToLobby();
  }, 2000);
});

$("chatForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!roomSocket || roomSocket.readyState !== WebSocket.OPEN) return;
  const msg = $("chatInput").value.trim();
  if (!msg) return;
  roomSocket.send(JSON.stringify({ type: "chat", message: msg }));
  $("chatInput").value = "";
});

// ---------- RESIZABLE PANELS ----------
function resizable(handle, onDrag, onKey) {
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => { onDrag(ev); codeEditor?.refresh(); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", () => handle.removeEventListener("pointermove", move), { once: true });
  });
  handle.addEventListener("keydown", (e) => { if (onKey(e.key)) { e.preventDefault(); codeEditor?.refresh(); } });
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
let leftPct = 42;
const setLeft = (v) => { leftPct = clamp(v, 22, 70); $("workspace").style.setProperty("--left", `${leftPct}%`); };
resizable($("splitV"), (e) => setLeft((e.clientX / $("workspace").clientWidth) * 100), (key) => {
  if (key !== "ArrowLeft" && key !== "ArrowRight") return false;
  setLeft(leftPct + (key === "ArrowRight" ? 3 : -3));
  return true;
});
const setConsole = (px) => $("console").style.setProperty("--console", `${clamp(px, 46, $("submitForm").clientHeight * 0.65)}px`);
resizable($("splitH"), (e) => setConsole($("submitForm").getBoundingClientRect().bottom - e.clientY), (key) => {
  if (key !== "ArrowUp" && key !== "ArrowDown") return false;
  setConsole($("console").offsetHeight + (key === "ArrowUp" ? 30 : -30));
  return true;
});

addEventListener("beforeunload", (e) => { if (match && !match.over) e.preventDefault(); });
addEventListener("hashchange", route);

(function restoreSession() {
  try {
    const savedToken = localStorage.getItem(AUTH_TOKEN_KEY);
    if (!savedToken) return;
    const payload = decodeJwt(savedToken);
    if (!payload?.userid || (payload.exp && payload.exp * 1000 <= Date.now())) {
      saveAuthToken(null);
      clearActiveMatch();
      return;
    }
    authToken = savedToken;
    currentUser = payload;
    names.set(currentUser.userid, currentUser.username);
    $("meUsername").textContent = currentUser.username ?? "-";
    $("meScore").textContent = currentUser.score ?? 0;
    tryResumeMatch();
  } catch { /* ignore storage errors */ }
})();

route();
