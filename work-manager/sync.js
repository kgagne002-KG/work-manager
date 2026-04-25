// sync.js
import { getClient, getAuthedUserId } from "./supabaseClient.js";

function ensureMeta(state) {
  if (!state.meta) state.meta = {};
  if (!Array.isArray(state.meta.changes)) state.meta.changes = [];
  if (typeof state.meta.lastPulledTs !== "number") state.meta.lastPulledTs = 0;
}

function upsertById(arr, obj) {
  const i = arr.findIndex((x) => x.id === obj.id);
  if (i >= 0) arr[i] = obj;
  else arr.unshift(obj);
}

function applyOne(state, c) {
  const id = c.entity_id;

  if (c.entity === "task") {
    if (c.op === "delete") {
      state.tasks = state.tasks.filter((t) => t.id !== id);
      return;
    }
    if (c.payload) upsertById(state.tasks, c.payload);
    return;
  }

  if (c.entity === "project") {
    if (c.op === "delete") {
      if (id === "inbox") return;
      state.projects = state.projects.filter((p) => p.id !== id);
      state.tasks.forEach((t) => {
        if (t.projectId === id) t.projectId = "inbox";
      });
      state.notes.forEach((n) => {
        if (n.projectId === id) n.projectId = "inbox";
      });
      return;
    }
    if (c.payload) upsertById(state.projects, c.payload);
    return;
  }

  if (c.entity === "note") {
    if (c.op === "delete") {
      state.notes = state.notes.filter((n) => n.id !== id);
      return;
    }
    if (c.payload) upsertById(state.notes, c.payload);
    return;
  }
}

export async function syncNow(state) {
  ensureMeta(state);

  const sb = getClient();
  if (!sb) throw new Error("Supabase config missing (URL + key).");

  const userId = await getAuthedUserId();
  if (!userId) throw new Error("Not signed in to Supabase.");

  // PUSH
  const unsynced = state.meta.changes.filter((c) => !c.syncedAt);
  if (unsynced.length) {
    const rows = unsynced.map((c) => ({
      id: c.id,
      user_id: userId,
      ts: c.ts,
      entity: c.entity,
      entity_id: c.entityId,
      op: c.op,
      payload: c.data ?? null,
    }));

    const { error } = await sb.from("wm_changes").insert(rows);
    if (error) throw error;

    const now = Date.now();
    unsynced.forEach((c) => (c.syncedAt = now));
  }

  // PULL
  const since = state.meta.lastPulledTs || 0;
  const { data, error } = await sb
    .from("wm_changes")
    .select("id, ts, entity, entity_id, op, payload")
    .gt("ts", since)
    .order("ts", { ascending: true })
    .limit(2000);

  if (error) throw error;

  let maxTs = since;
  for (const r of data || []) {
    applyOne(state, {
      entity: r.entity,
      entity_id: r.entity_id,
      op: r.op,
      payload: r.payload,
      ts: r.ts,
    });
    if (r.ts > maxTs) maxTs = r.ts;
  }

  state.meta.lastPulledTs = maxTs;

  return {
    pushed: unsynced.length,
    pulled: (data || []).length,
    applied: (data || []).length,
  };
}
