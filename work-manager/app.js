import {
  canCreateUser,
  registerUser,
  loginUser,
  saveVault,
  resetVault,
} from "./auth.js";
import {
  getSupabaseConfig,
  setSupabaseConfig,
  signInWithPassword,
  signInWithGitHubOAuth,
  signOut,
  getAuthedUserId,
  getClient,
  handleOAuthCallbackIfPresent,
} from "./supabaseClient.js";
import { syncNow } from "./sync.js";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const uid = () =>
  crypto.randomUUID
    ? crypto.randomUUID()
    : String(Date.now()) + Math.random().toString(16).slice(2);
const PRIORITY_WEIGHT = { high: 3, medium: 2, low: 1 };
const STATUS_LABEL = { open: "Open", doing: "Doing", done: "Done" };

let state = null;
let session = { username: null, aesKey: null };

function escapeHtml(str) {
  return String(str ?? "").replace(
    /[&<>"']/g,
    (m) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      })[m],
  );
}

function parseTags(str) {
  return (str || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 12);
}

function formatDue(due) {
  if (!due) return "";
  const t = new Date(due + "T00:00:00");
  return t.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function isDueSoon(due, days = 7) {
  if (!due) return false;
  const now = new Date();
  const start = new Date(now.toDateString());
  const end = new Date(start);
  end.setDate(end.getDate() + days);
  const d = new Date(due + "T00:00:00");
  return d >= start && d <= end;
}

function projectName(projectId) {
  const p = state.projects.find((x) => x.id === projectId);
  return p ? p.name : "Inbox";
}

function ensureMeta() {
  if (!state.meta)
    state.meta = { changes: [], lastExportAt: null, lastPulledTs: 0 };
  if (!Array.isArray(state.meta.changes)) state.meta.changes = [];
  if (typeof state.meta.lastPulledTs !== "number") state.meta.lastPulledTs = 0;
}

function recordChange(entry) {
  ensureMeta();
  state.meta.changes.unshift({
    id: uid(),
    ts: Date.now(),
    syncedAt: null,
    ...entry,
  });
  state.meta.changes = state.meta.changes.slice(0, 5000);
}

async function persist() {
  if (!session.username || !session.aesKey || !state) return;
  await saveVault(session.username, session.aesKey, state);
  renderAll();
}

/* ===== NAV ===== */
$$(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    $$(".nav-item").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const view = btn.dataset.view;
    $$(".view").forEach((v) => v.classList.add("hidden"));
    $("#view-" + view).classList.remove("hidden");
    renderAll();
  });
});

/* ===== AUTH UI (local vault) ===== */
function showAuth() {
  $("#authOverlay").style.display = "grid";
}
function hideAuth() {
  $("#authOverlay").style.display = "none";
}

function updateUserLabel() {
  $("#currentUserLabel").textContent = session.username
    ? session.username
    : "Not signed in";
  $("#userPill .dot").style.background = session.username
    ? "var(--ok)"
    : "var(--warn)";
  $("#userPill .dot").style.boxShadow = session.username
    ? "0 0 0 3px rgba(61,220,151,.18)"
    : "0 0 0 3px rgba(255,204,102,.18)";
}

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#loginMsg").textContent = "";
  const fd = new FormData(e.target);
  try {
    const res = await loginUser(fd.get("username"), fd.get("password"));
    session = { username: res.username, aesKey: res.aesKey };
    state = res.state;
    ensureMeta();
    updateUserLabel();
    hideAuth();

    // Handle OAuth callback + auto reconnect after local login
    await autoReconnectSupabase();

    renderAll();
  } catch (err) {
    $("#loginMsg").textContent = err?.message || "Login failed";
  }
});

$("#registerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#registerMsg").textContent = "";
  const fd = new FormData(e.target);
  try {
    const ok = await canCreateUser();
    if (!ok) throw new Error("User limit reached (3)");
    await registerUser(fd.get("username"), fd.get("password"));
    $("#registerMsg").textContent = "User created. You can log in now.";
    e.target.reset();
  } catch (err) {
    $("#registerMsg").textContent = err?.message || "Create failed";
  }
});

$("#logoutBtn").addEventListener("click", () => {
  session = { username: null, aesKey: null };
  state = null;
  updateUserLabel();
  showAuth();
});

$("#resetUserBtn").addEventListener("click", async () => {
  if (!session.username) return;
  const ok = confirm(
    "Reset your data? This wipes ONLY your local vault on this device.",
  );
  if (!ok) return;
  state = await resetVault(session.username, session.aesKey);
  ensureMeta();
  await persist();
});

/* ===== SELECT DROPDOWNS ===== */
function fillProjectSelect(selectEl, includeAll = false) {
  selectEl.innerHTML = "";
  if (includeAll) {
    const opt = document.createElement("option");
    opt.value = "all";
    opt.textContent = "Project: All";
    selectEl.appendChild(opt);
  }
  state.projects.forEach((p) => {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    selectEl.appendChild(opt);
  });
}

function syncProjectSelects() {
  fillProjectSelect($("#projectSelect"));
  fillProjectSelect($("#noteProjectSelect"));
  fillProjectSelect($("#quickProjectSelect"));
  fillProjectSelect($("#filterProject"), true);

  $("#filterProject").value = "all";
  $("#projectSelect").value = "inbox";
  $("#noteProjectSelect").value = "inbox";
  $("#quickProjectSelect").value = "inbox";
}

/* ===== TASKS ===== */
function addTask(data) {
  const task = {
    id: uid(),
    title: String(data.title || "").trim(),
    details: String(data.details || "").trim(),
    status: data.status || "open",
    priority: data.priority || "medium",
    due: data.due || "",
    tags: parseTags(data.tags),
    projectId: data.projectId || "inbox",
    focus: !!data.focus,
    repeat: data.repeat || "none",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    doneAt: null,
  };
  state.tasks.unshift(task);
  recordChange({ op: "create", entity: "task", entityId: task.id, data: task });
  persist();
}

function computeNextDue(due, repeat) {
  const base = due ? new Date(due + "T00:00:00") : new Date();
  const next = new Date(base);
  if (repeat === "daily") next.setDate(next.getDate() + 1);
  if (repeat === "weekly") next.setDate(next.getDate() + 7);
  if (repeat === "monthly") next.setMonth(next.getMonth() + 1);
  return next.toISOString().slice(0, 10);
}

function spawnRecurringIfNeeded(task) {
  if (task.repeat === "none") return;
  const nextTask = {
    ...task,
    id: uid(),
    status: "open",
    doneAt: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    due: computeNextDue(task.due, task.repeat),
    focus: false,
  };
  state.tasks.unshift(nextTask);
  recordChange({
    op: "create",
    entity: "task",
    entityId: nextTask.id,
    data: nextTask,
  });
}

function updateTask(id, patch) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return;

  const prevStatus = t.status;
  Object.assign(t, patch);
  t.updatedAt = Date.now();

  if (patch.status === "done" && prevStatus !== "done") {
    t.doneAt = Date.now();
    spawnRecurringIfNeeded(t);
  }
  if (patch.status && patch.status !== "done") t.doneAt = null;

  recordChange({ op: "update", entity: "task", entityId: id, data: { ...t } });
  persist();
}

function deleteTask(id) {
  state.tasks = state.tasks.filter((x) => x.id !== id);
  recordChange({ op: "delete", entity: "task", entityId: id, data: null });
  persist();
}

/* ===== PROJECTS ===== */
function addProject(data) {
  const proj = {
    id: uid(),
    name: String(data.name || "").trim(),
    owner: String(data.owner || "").trim(),
    goal: String(data.goal || "").trim(),
    createdAt: Date.now(),
  };
  state.projects.push(proj);
  recordChange({
    op: "create",
    entity: "project",
    entityId: proj.id,
    data: proj,
  });
  persist();
}

function deleteProject(id) {
  if (id === "inbox") return;
  state.tasks.forEach((t) => {
    if (t.projectId === id) t.projectId = "inbox";
  });
  state.notes.forEach((n) => {
    if (n.projectId === id) n.projectId = "inbox";
  });
  state.projects = state.projects.filter((p) => p.id !== id);
  recordChange({ op: "delete", entity: "project", entityId: id, data: null });
  persist();
}

/* ===== NOTES ===== */
function addNote(data) {
  const note = {
    id: uid(),
    title: String(data.title || "").trim(),
    body: String(data.body || "").trim(),
    projectId: data.projectId || "inbox",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  state.notes.unshift(note);
  recordChange({ op: "create", entity: "note", entityId: note.id, data: note });
  persist();
}

function deleteNote(id) {
  state.notes = state.notes.filter((n) => n.id !== id);
  recordChange({ op: "delete", entity: "note", entityId: id, data: null });
  persist();
}

/* ===== FORMS ===== */
$("#taskForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  addTask({
    title: fd.get("title"),
    details: fd.get("details"),
    status: fd.get("status"),
    priority: fd.get("priority"),
    due: fd.get("due"),
    tags: fd.get("tags"),
    projectId: fd.get("projectId"),
    focus: fd.get("focus") === "on",
    repeat: fd.get("repeat"),
  });
  e.target.reset();
  $("#projectSelect").value = "inbox";
});

$("#quickTaskForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  addTask({
    title: fd.get("title"),
    details: "",
    status: "open",
    priority: fd.get("priority"),
    due: fd.get("due"),
    tags: fd.get("tags"),
    projectId: fd.get("projectId"),
    focus: fd.get("focus") === "on",
    repeat: fd.get("repeat"),
  });
  e.target.reset();
  $("#quickProjectSelect").value = "inbox";
});

$("#projectForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  addProject(Object.fromEntries(fd.entries()));
  e.target.reset();
});

$("#noteForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  addNote(Object.fromEntries(fd.entries()));
  e.target.reset();
  $("#noteProjectSelect").value = "inbox";
});

/* ===== FILTERS ===== */
[
  "#taskSearch",
  "#filterStatus",
  "#filterPriority",
  "#filterProject",
  "#filterFocus",
].forEach((sel) => {
  const el = $(sel);
  el && el.addEventListener("input", renderTasks);
  el && el.addEventListener("change", renderTasks);
});
$("#noteSearch").addEventListener("input", renderNotes);

/* ===== Supabase Settings UI ===== */
function setSbMsg(msg) {
  $("#sbMsg").textContent = msg || "";
}

async function hydrateSupabaseUI() {
  const cfg = getSupabaseConfig();
  $("#sbUrl").value = cfg.url;
  $("#sbKey").value = cfg.key;

  const uid = await getAuthedUserId().catch(() => null);
  $("#sbStatus").textContent = uid
    ? `Connected (user_id: ${uid})`
    : "Not connected";
}

async function autoReconnectSupabase() {
  // 1) If we returned from GitHub OAuth, exchange code for session
  try {
    await handleOAuthCallbackIfPresent();
  } catch (e) {
    setSbMsg(e?.message || "OAuth callback handling failed");
  }

  // 2) If config exists, refresh UI and show connected status if session exists
  const cfg = getSupabaseConfig();
  if (!cfg.url || !cfg.key) return;

  await hydrateSupabaseUI();
  const uid = await getAuthedUserId().catch(() => null);
  if (uid) setSbMsg("Auto‑reconnected to Supabase (GitHub) session.");
}

$("#sbSaveCfgBtn").addEventListener("click", () => {
  setSupabaseConfig($("#sbUrl").value, $("#sbKey").value);
  setSbMsg("Saved Supabase config.");
  hydrateSupabaseUI();
});

// IMPORTANT: "Sign In" uses GitHub OAuth by default.
// If you fill BOTH email and password, we try password sign-in (optional).
$("#sbSignInBtn").addEventListener("click", async () => {
  try {
    setSbMsg("");

    const email = ($("#sbEmail").value || "").trim();
    const pass = $("#sbPassword").value || "";

    // If user supplied email+password, try password login.
    // Otherwise, use GitHub OAuth (recommended for your setup). [5](https://supabase.com/docs/reference/javascript/auth-signinwithoauth)
    if (email && pass) {
      await signInWithPassword(email, pass);
      setSbMsg("Signed in to Supabase (email/password).");
      await hydrateSupabaseUI();
      return;
    }

    // GitHub OAuth
    setSbMsg("Redirecting to GitHub...");
    await signInWithGitHubOAuth(); // redirects
  } catch (err) {
    setSbMsg(err?.message || "Supabase sign-in failed");
  }
});

$("#sbSignOutBtn").addEventListener("click", async () => {
  await signOut();
  setSbMsg("Signed out.");
  hydrateSupabaseUI();
});

// Test Connection (optional button in HTML with id="sbTestBtn")
const testBtn = $("#sbTestBtn");
if (testBtn) {
  testBtn.addEventListener("click", async () => {
    try {
      setSbMsg("Testing connection...");

      const cfg = getSupabaseConfig();
      if (!cfg.url || !cfg.key) {
        setSbMsg(
          "Missing Supabase URL/key. Paste them and click Save Config first.",
        );
        return;
      }

      const sb = getClient();
      if (!sb) {
        setSbMsg("Client not created. Click Save Config first.");
        return;
      }

      // This checks DB reachability + table existence + RLS behavior.
      const uid = await getAuthedUserId().catch(() => null);
      const { error } = await sb.from("wm_changes").select("id").limit(1);

      if (error) {
        setSbMsg(
          uid
            ? `Connected + signed in, but DB test failed: ${error.message}`
            : `Supabase reachable, but not signed in. DB test failed: ${error.message}`,
        );
        return;
      }

      setSbMsg(
        uid
          ? "✅ Connection OK + Signed in + DB OK"
          : "✅ Connection OK + DB OK (not signed in)",
      );
      hydrateSupabaseUI();
    } catch (err) {
      setSbMsg(err?.message || "Test failed");
    }
  });
}

$("#sbSyncNowBtn").addEventListener("click", async () => {
  try {
    setSbMsg("Syncing...");
    const res = await syncNow(state);
    await persist();
    setSbMsg(
      `Sync complete. Pushed: ${res.pushed}, Pulled: ${res.pulled}, Applied: ${res.applied}`,
    );
    hydrateSupabaseUI();
  } catch (err) {
    setSbMsg(err?.message || "Sync failed");
  }
});

/* ===== RENDER ===== */
function renderAll() {
  if (!state) return;
  syncProjectSelects();
  renderDashboard();
  renderTasks();
  renderProjects();
  renderNotes();
  renderUpcoming();
  renderKanban();
}

function renderDashboard() {
  const open = state.tasks.filter((t) => t.status !== "done").length;
  const focusCount = state.tasks.filter(
    (t) => t.status !== "done" && t.focus,
  ).length;
  const dueSoon = state.tasks.filter(
    (t) => t.status !== "done" && isDueSoon(t.due, 7),
  ).length;

  $("#statOpen").textContent = open;
  $("#statFocus").textContent = focusCount;
  $("#statDueSoon").textContent = dueSoon;

  const focus = state.tasks
    .filter((t) => t.status !== "done")
    .slice()
    .sort((a, b) => {
      const f = (b.focus === true) - (a.focus === true);
      if (f !== 0) return f;
      const pw = PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority];
      if (pw !== 0) return pw;
      const ad = a.due ? new Date(a.due) : new Date("9999-12-31");
      const bd = b.due ? new Date(b.due) : new Date("9999-12-31");
      return ad - bd;
    })
    .slice(0, 6);

  $("#todayFocusList").innerHTML = focus.length
    ? ""
    : `<div class="muted">No tasks yet. Add one on the left 👈</div>`;
  focus.forEach((t) =>
    $("#todayFocusList").appendChild(taskRow(t, { compact: true })),
  );
}
function renderTasks() {}
function renderProjects() {}
function renderNotes() {}
function renderUpcoming() {}
function renderKanban() {}

function taskRow() {
  const d = document.createElement("div");
  d.textContent = "(task)";
  return d;
}

function kanbanCard() {
  const d = document.createElement("div");
  d.textContent = "(card)";
  return d;
}
/* Keep your existing renderTasks/renderProjects/renderNotes/renderUpcoming/renderKanban/taskRow/kanbanCard here.
   (No changes needed for GitHub OAuth.)
*/

// ===== INIT =====
updateUserLabel();
showAuth();
