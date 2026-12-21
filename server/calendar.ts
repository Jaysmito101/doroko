import { randomBytes } from "node:crypto";
import type { DeviceNotice } from "../shared/bridge.ts";
import { CAL_LIMITS, nextAfter, retryDelay, validTarget, validateEventInput, validateHandover, type AgentQueue, type CalEvent, type EventInput, type Job, type JobState, type Target } from "../shared/calendar.ts";
import type { DeviceJob } from "../shared/protocol.ts";
import type { Session } from "./auth.ts";
import { audit } from "./audit.ts";
import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import { hit } from "./ratelimit.ts";
import { validNotesQuery, validateRpc } from "../shared/rpc.ts";

/**
 * The account calendar and the agent queues.
 *
 *   Event   an agent task at a time (once, or every N minutes) for one agent on one device: continue a conversation or start a fresh one,
 *           optionally with another conversation's transcript as shared context. Created in the dashboard, or by an agent (only for its own device).
 *   Job     an event that came due (or a handover) waiting in its agent's queue. The dispatcher hands a job to the device when the device is
 *           online and its agent is free, one at a time per device. A busy or offline agent makes it wait (up to a day); a failed delivery is
 *           retried with growing pauses, then the job fails and the person is told. When the conversation it should continue is gone, it starts
 *           a fresh one instead. The device reports when the reply it started has finished.
 *   Handover moving a conversation to another agent (and/or device): its history is exported from the source, sent to the target in pieces,
 *           becomes a conversation there with a private transcript file, the source is marked (or removed), and a job briefs the new agent.
 *
 * Only the owner can see or touch their events and jobs; a device can only queue work for itself.
 */

db.run(`CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', prompt TEXT NOT NULL, target TEXT NOT NULL,
  at INTEGER NOT NULL, every INTEGER, next_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1,
  context_meta TEXT, context_text TEXT, created_by TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, runs INTEGER NOT NULL DEFAULT 0, last_run INTEGER
)`);
db.run("CREATE INDEX IF NOT EXISTS calendar_events_due ON calendar_events (next_at)");
db.run("CREATE INDEX IF NOT EXISTS calendar_events_user ON calendar_events (user_id)");
db.run(`CREATE TABLE IF NOT EXISTS calendar_jobs (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, event_id TEXT,
  kind TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL, target TEXT NOT NULL, dev TEXT NOT NULL,
  context_text TEXT, context_title TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL,
  last_error TEXT, thread TEXT, turn TEXT, priority INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, checked_at INTEGER NOT NULL DEFAULT 0
)`);
db.run("CREATE INDEX IF NOT EXISTS calendar_jobs_state ON calendar_jobs (state, next_try_at)");
db.run("CREATE INDEX IF NOT EXISTS calendar_jobs_user ON calendar_jobs (user_id, created_at)");

// ---------------- what the rest of the server gives this module ----------------
export type RpcResult = { ok: boolean; result?: unknown; error?: string };
type Deps = {
  call(dev: string, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<RpcResult>;
  online(dev: string): boolean;
  /** Tell this user's dashboards to reload the calendar. */
  changed(userId: number): void;
  /** Put something in the device owner's inbox. */
  notice(dev: string, n: Omit<DeviceNotice, "t">): void;
};
let deps: Deps | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
export function initCalendar(d: Deps, tickMs = 3000) {
  deps = d;
  // A restart in the middle of a delivery: try it again. The device recognises a job it already started, so it never runs twice.
  db.query("UPDATE calendar_jobs SET state = 'waiting', next_try_at = ? WHERE state = 'delivering'").run(Date.now());
  clearInterval(timer);
  timer = setInterval(() => void tick(), tickMs);
  timer.unref?.();
}
export function stopCalendar() { clearInterval(timer); timer = undefined; deps = null; hold.clear(); }
/** Devices whose agent answered "busy": their whole queue waits until then, so jobs keep their order. */
const hold = new Map<string, number>();

const MIN_PROTOCOL = 19;
const hex = () => randomBytes(8).toString("hex");
const now = () => Date.now();

// ---------------- rows ----------------
type EventRow = { id: string; user_id: number; title: string; notes: string; prompt: string; target: string; at: number; every: number | null; next_at: number | null; enabled: number; context_meta: string | null; created_by: string; created_at: number; updated_at: number; runs: number; last_run: number | null };
type JobRow = { id: string; user_id: number; event_id: string | null; kind: string; title: string; prompt: string; target: string; dev: string; context_text: string | null; context_title: string | null; state: string; attempts: number; next_try_at: number; last_error: string | null; thread: string | null; turn: string | null; priority: number; created_at: number; started_at: number | null; ended_at: number | null; checked_at: number };
const toEvent = (r: EventRow): CalEvent => ({
  id: r.id, title: r.title, notes: r.notes, prompt: r.prompt, target: JSON.parse(r.target), at: r.at, ...(r.every ? { every: r.every } : {}), nextAt: r.next_at,
  enabled: !!r.enabled, ...(r.context_meta ? { context: JSON.parse(r.context_meta) } : {}), createdBy: r.created_by === "agent" ? "agent" : "user",
  createdAt: r.created_at, updatedAt: r.updated_at, runs: r.runs, ...(r.last_run ? { lastRun: r.last_run } : {}),
});
const toJob = (r: JobRow): Job => ({
  id: r.id, ...(r.event_id ? { eventId: r.event_id } : {}), kind: r.kind === "handover" ? "handover" : "task", title: r.title, prompt: r.prompt, target: JSON.parse(r.target),
  state: r.state as JobState, attempts: r.attempts, nextTryAt: r.next_try_at, ...(r.last_error ? { lastError: r.last_error } : {}),
  ...(r.thread ? { thread: r.thread } : {}), ...(r.turn ? { turn: r.turn } : {}), priority: r.priority, createdAt: r.created_at,
  ...(r.started_at ? { startedAt: r.started_at } : {}), ...(r.ended_at ? { endedAt: r.ended_at } : {}), hasContext: !!r.context_text,
});
const eventRow = (id: string) => db.query<EventRow, [string]>("SELECT * FROM calendar_events WHERE id = ?").get(id);
const jobRow = (id: string) => db.query<JobRow, [string]>("SELECT * FROM calendar_jobs WHERE id = ?").get(id);
const ownsDevice = (userId: number, dev: string) => db.query<{ name: string; protocol: number }, [string, number]>("SELECT name, protocol FROM devices WHERE id = ? AND owner_id = ?").get(dev, userId);
const deviceRow = (dev: string) => db.query<{ owner_id: number; name: string; protocol: number }, [string]>("SELECT owner_id, name, protocol FROM devices WHERE id = ?").get(dev);
const changed = (userId: number) => deps?.changed(userId);

class CalError extends Error { constructor(public status: number, msg: string) { super(msg); } }

// ---------------- events ----------------
/** A conversation's transcript, fetched from its device, to give an event as shared context. */
async function fetchContext(dev: string, thread: string): Promise<{ meta: CalEvent["context"]; text: string }> {
  if (!deps) throw new CalError(503, "the calendar is not running");
  if (!deps.online(dev)) throw new CalError(409, "the device with that conversation is offline, so its transcript cannot be shared now");
  const r = await deps.call(dev, "chat.transcript", { thread, max: CAL_LIMITS.context });
  if (!r.ok) throw new CalError(422, `could not read that conversation: ${r.error ?? "device error"}`);
  const t = r.result as { title?: unknown; text?: unknown };
  if (typeof t?.text !== "string") throw new CalError(422, "the device sent an unreadable transcript");
  const text = t.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").slice(0, CAL_LIMITS.context);
  if (!text.trim()) throw new CalError(422, "that conversation is empty");
  return { meta: { dev, thread, title: typeof t.title === "string" ? t.title.slice(0, 80) : "conversation", chars: text.length }, text };
}

async function saveEvent(userId: number, input: EventInput, by: "user" | "agent", existing?: EventRow): Promise<CalEvent> {
  if (!ownsDevice(userId, input.target.dev)) throw new CalError(404, "that device is not available to this account");
  if (input.context && !ownsDevice(userId, input.context.dev)) throw new CalError(404, "the shared conversation's device is not available to this account");
  if (!existing && (db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM calendar_events WHERE user_id = ?").get(userId)?.n ?? 0) >= CAL_LIMITS.events)
    throw new CalError(409, `at most ${CAL_LIMITS.events} calendar events; delete some first`);
  const oldMeta = existing?.context_meta ? JSON.parse(existing.context_meta) as CalEvent["context"] : undefined;
  let meta: string | null = existing?.context_meta ?? null, text: string | null | undefined = undefined; // undefined: keep what is stored
  if (!input.context) { meta = null; text = null; }
  else if (!oldMeta || oldMeta.dev !== input.context.dev || oldMeta.thread !== input.context.thread) {
    const c = await fetchContext(input.context.dev, input.context.thread);
    meta = JSON.stringify(c.meta); text = c.text;
  }
  const t = now();
  const same = !!existing && existing.at === input.at && (existing.every ?? undefined) === input.every;
  let next: number | null = null;
  if (input.enabled) {
    if (input.every) next = same && existing!.next_at ? existing!.next_at : input.at > t ? input.at : nextAfter(input.at, input.every, t);
    else next = same && existing!.runs > 0 ? null : Math.max(input.at, t - 60_000); // a one-off in the past runs now (unless it already ran)
  }
  if (existing) {
    db.query(`UPDATE calendar_events SET title = ?, notes = ?, prompt = ?, target = ?, at = ?, every = ?, next_at = ?, enabled = ?, context_meta = ?,
      context_text = COALESCE(?, context_text), updated_at = ? WHERE id = ?`)
      .run(input.title, input.notes, input.prompt, JSON.stringify(input.target), input.at, input.every ?? null, next, input.enabled ? 1 : 0, meta, text === undefined ? null : text, t, existing.id);
    if (text === null) db.query("UPDATE calendar_events SET context_text = NULL WHERE id = ?").run(existing.id);
    changed(userId);
    return toEvent(eventRow(existing.id)!);
  }
  const id = hex();
  db.query(`INSERT INTO calendar_events (id, user_id, title, notes, prompt, target, at, every, next_at, enabled, context_meta, context_text, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, userId, input.title, input.notes, input.prompt, JSON.stringify(input.target), input.at, input.every ?? null,
    next, input.enabled ? 1 : 0, meta, text ?? null, by, t, t);
  changed(userId);
  queueMicrotask(() => void tick());
  return toEvent(eventRow(id)!);
}

function deleteEvent(userId: number, id: string) {
  const r = db.query("DELETE FROM calendar_events WHERE id = ? AND user_id = ?").run(id, userId);
  if (!r.changes) throw new CalError(404, "unknown event");
  db.query("UPDATE calendar_jobs SET state = 'cancelled', ended_at = ? WHERE event_id = ? AND state IN ('queued', 'waiting')").run(now(), id);
  changed(userId);
}

// ---------------- jobs ----------------
function enqueue(userId: number, j: { eventId?: string; kind: "task" | "handover"; title: string; prompt: string; target: Target; contextText?: string | null; contextTitle?: string; priority?: number }): Job {
  const id = hex(), t = now();
  db.query(`INSERT INTO calendar_jobs (id, user_id, event_id, kind, title, prompt, target, dev, context_text, context_title, state, next_try_at, priority, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?,?,?)`).run(id, userId, j.eventId ?? null, j.kind, j.title, j.prompt, JSON.stringify(j.target), j.target.dev,
    j.contextText ?? null, j.contextTitle ?? null, t, j.priority ?? 0, t);
  changed(userId);
  queueMicrotask(() => void tick());
  return toJob(jobRow(id)!);
}

function setJob(id: string, fields: Partial<Record<"state" | "attempts" | "next_try_at" | "last_error" | "thread" | "turn" | "target" | "started_at" | "ended_at" | "checked_at" | "priority", unknown>>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  db.query(`UPDATE calendar_jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...(Object.values(fields) as any[]), id);
  const r = jobRow(id);
  if (r) changed(r.user_id);
}

/** Events that came due become jobs. */
function expandDue(t: number) {
  const due = db.query<EventRow & { context_text: string | null }, [number]>("SELECT * FROM calendar_events WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? LIMIT 50").all(t);
  for (const e of due) {
    const meta = e.context_meta ? JSON.parse(e.context_meta) as CalEvent["context"] : undefined;
    const target = JSON.parse(e.target) as Target;
    if (!deviceRow(target.dev)) { db.query("UPDATE calendar_events SET enabled = 0, next_at = NULL WHERE id = ?").run(e.id); changed(e.user_id); continue; }
    // a repeating task whose last run is still waiting for its agent is not queued a second time
    if (db.query("SELECT 1 FROM calendar_jobs WHERE event_id = ? AND state IN ('queued', 'waiting', 'delivering')").get(e.id)) {
      db.query("UPDATE calendar_events SET next_at = ? WHERE id = ?").run(nextAfter(e.at, e.every ?? undefined, t), e.id);
      continue;
    }
    enqueue(e.user_id, { eventId: e.id, kind: "task", title: e.title, prompt: e.prompt, target, contextText: e.context_text, contextTitle: meta?.title });
    db.query("UPDATE calendar_events SET runs = runs + 1, last_run = ?, next_at = ? WHERE id = ?").run(t, nextAfter(e.at, e.every ?? undefined, t), e.id);
    changed(e.user_id);
  }
}

const BUSY = /busy|too many agent runs|still answering/i;
const GONE_THREAD = /unknown thread|different workspace or agent|handed over/i;
const OFFLINE = /^(offline|device disconnected)$/i;
const BUSY_RETRY_MS = 30_000;

function fail(j: JobRow, why: string) {
  setJob(j.id, { state: "failed", last_error: why.slice(0, 300), ended_at: now() });
  const target = JSON.parse(j.target) as Target;
  deps?.notice(j.dev, { ws: target.ws, ...(j.thread ? { thread: j.thread } : {}), kind: "schedule", level: "error", title: `"${j.title}" did not run`, body: why.slice(0, 300) });
}

/** Hand one job to its device. */
async function deliver(j: JobRow) {
  if (!deps) return;
  const target = JSON.parse(j.target) as Target;
  setJob(j.id, { state: "delivering", attempts: j.attempts + 1 });
  const r = await deps.call(j.dev, "chat.send", {
    ws: target.ws, agent: target.agent, prompt: j.prompt, ...(target.thread ? { thread: target.thread } : {}), ...(target.model ? { model: target.model } : {}), ...(target.effort ? { effort: target.effort } : {}),
    job: j.id, origin: j.kind === "handover" ? "handover" : "queue", ...(j.context_text ? { context: j.context_text, contextTitle: j.context_title ?? "" } : {}),
  }, 30_000);
  const t = now();
  if (jobRow(j.id)?.state !== "delivering") return; // it already finished, or its account is gone
  if (r.ok) {
    const res = r.result as { id?: string; turn?: string };
    setJob(j.id, { state: "running", thread: res?.id ?? null, turn: res?.turn ?? null, started_at: t, checked_at: t, last_error: null });
    return;
  }
  const why = r.error ?? "device error";
  if (BUSY.test(why)) hold.set(j.dev, t + BUSY_RETRY_MS);
  if (BUSY.test(why) || OFFLINE.test(why)) { setJob(j.id, { state: "waiting", attempts: j.attempts, next_try_at: t, last_error: BUSY.test(why) ? "agent busy" : "device offline" }); return; }
  if (target.thread && GONE_THREAD.test(why)) { // the conversation it should continue is gone: start a fresh one
    const { thread: _gone, ...fresh } = target;
    setJob(j.id, { state: "queued", attempts: j.attempts, next_try_at: t, target: JSON.stringify(fresh), last_error: "the conversation was gone; starting a fresh one" });
    return;
  }
  if (j.attempts + 1 >= CAL_LIMITS.maxAttempts) return fail(j, why);
  setJob(j.id, { state: "waiting", next_try_at: t + retryDelay(j.attempts + 1), last_error: why.slice(0, 300) });
}

/** Finished jobs are history for 30 days; a delivered transcript is not kept longer than needed. */
let pruned = 0;
function prune(t: number) {
  if (t - pruned < 10 * 60_000) return;
  pruned = t;
  db.query("DELETE FROM calendar_jobs WHERE state IN ('done', 'failed', 'cancelled') AND COALESCE(ended_at, created_at) < ?").run(t - 30 * 86400_000);
  db.query("UPDATE calendar_jobs SET context_text = NULL WHERE context_text IS NOT NULL AND state IN ('done', 'failed', 'cancelled') AND COALESCE(ended_at, created_at) < ?").run(t - 86400_000);
}

/** Ask the device how a running job's conversation stands (its report may have been lost). */
async function checkRunning(j: JobRow) {
  const r = await deps!.call(j.dev, "chat.thread", { thread: j.thread!, rev: 1e9 }, 10_000);
  if (jobRow(j.id)?.state !== "running") return; // reported meanwhile
  if (!r.ok) { if (/unknown thread/.test(r.error ?? "")) finish(j, "stopped", "the conversation was deleted"); return; }
  const t = (r.result as { thread?: { running?: boolean; last?: string } })?.thread;
  if (t?.running === false) finish(j, t.last === "error" || t.last === "stopped" ? t.last : "done");
}

/** A job's reply ended. Stopping it yourself is not a failure; an error is, and you hear about it. */
function finish(j: JobRow, how: "done" | "error" | "stopped", why?: string) {
  setJob(j.id, { state: how === "done" ? "done" : how === "stopped" ? "cancelled" : "failed", ended_at: now(), last_error: how === "done" ? null : why ?? (how === "stopped" ? "stopped" : "the reply ended with an error") });
  if (how === "error") deps?.notice(j.dev, { ws: (JSON.parse(j.target) as Target).ws, ...(j.thread ? { thread: j.thread } : {}), kind: "schedule", level: "error", title: `"${j.title}" ended with an error`.slice(0, 120), body: "Open the conversation to see what happened." });
  hold.delete(j.dev);
}

let ticking = false;
/** One pass: expand due events, deliver what can be delivered, check on running jobs. */
export async function tick() {
  if (ticking || !deps) return;
  ticking = true;
  try {
    const t = now();
    expandDue(t);
    // give up on jobs that waited too long for their agent
    for (const j of db.query<JobRow, [number]>("SELECT * FROM calendar_jobs WHERE state IN ('queued', 'waiting') AND created_at < ?").all(t - CAL_LIMITS.busyWaitHours * 3600_000))
      fail(j, `waited more than ${CAL_LIMITS.busyWaitHours} hours for the agent (${j.last_error ?? "never delivered"})`);
    // one delivery at a time per device: the device runs one agent reply at a time
    const busyDevs = new Set(db.query<{ dev: string }, []>("SELECT DISTINCT dev FROM calendar_jobs WHERE state IN ('delivering', 'running')").all().map((r) => r.dev));
    const ready = db.query<JobRow, [number]>("SELECT * FROM calendar_jobs WHERE state IN ('queued', 'waiting') AND next_try_at <= ? ORDER BY priority DESC, created_at ASC LIMIT 200").all(t);
    for (const j of ready) {
      if (busyDevs.has(j.dev) || (hold.get(j.dev) ?? 0) > t) continue;
      const dev = deviceRow(j.dev);
      if (!dev) { fail(j, "the device was removed"); continue; }
      if (!deps.online(j.dev)) { if (j.state !== "waiting" || j.last_error !== "device offline") setJob(j.id, { state: "waiting", last_error: "device offline" }); continue; }
      if (dev.protocol < MIN_PROTOCOL) { fail(j, "the device's daemon is too old for the agent queue; update it"); continue; }
      busyDevs.add(j.dev);
      void deliver(j).catch((e) => { console.error("calendar delivery failed", e instanceof Error ? e.message : e); }); // not awaited: a slow device must not hold up the others
    }
    // running jobs whose end we may have missed (the device was offline when the reply ended): ask once a minute
    for (const j of db.query<JobRow, [number]>("SELECT * FROM calendar_jobs WHERE state = 'running' AND checked_at < ? LIMIT 20").all(t - 60_000)) {
      if (!j.thread || !deps.online(j.dev)) continue;
      db.query("UPDATE calendar_jobs SET checked_at = ? WHERE id = ?").run(t, j.id);
      void checkRunning(j).catch(() => {});
    }
    prune(t);
  } catch (e) { console.error("calendar tick failed", e instanceof Error ? e.message : e); }
  finally { ticking = false; }
}

/** A device reports that a job's reply finished. Only the device the job went to can report it. */
export function jobReport(deviceId: string, m: DeviceJob) {
  const j = jobRow(m.job);
  if (!j || j.dev !== deviceId || (j.state !== "running" && j.state !== "delivering")) return;
  finish({ ...j, thread: m.thread }, m.state);
  setJob(j.id, { thread: m.thread });
  queueMicrotask(() => void tick());
}

/** The device came online: try its queue now. */
export function deviceOnline(deviceId: string) { hold.delete(deviceId); queueMicrotask(() => void tick()); }

/** Another of the owner's devices, by name, that is online (what an agent asks for after the person approved it on its own device). */
function otherDevice(dev: { owner_id: number }, deviceId: string, nameValue: unknown): { name: string; target: string } {
  if (!deps) throw new Error("the server is starting; try again shortly");
  const name = typeof nameValue === "string" ? nameValue.slice(0, 100) : "";
  if (!name) throw new Error("name the device");
  const found = db.query<{ id: string }, [number, string]>("SELECT id FROM devices WHERE owner_id = ? AND name = ? COLLATE NOCASE").all(dev.owner_id, name);
  if (found.length !== 1) throw new Error(found.length ? `more than one device is named "${name}"` : `no device named "${name}" on this account`);
  const target = found[0]!.id;
  if (target === deviceId) throw new Error("that is this device: leave out device");
  if (!deps.online(target)) throw new Error(`${name} is offline`);
  return { name, target };
}

// ---------------- requests from devices (agents using the calendar through the bridge) ----------------
export async function deviceRequest(deviceId: string, method: string, params: unknown): Promise<unknown> {
  const dev = deviceRow(deviceId);
  if (!dev) throw new Error("unknown device");
  const p = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
  const mine = (e: EventRow) => (JSON.parse(e.target) as Target).dev === deviceId;
  switch (method) {
    case "calendar.create": {
      if (!hit(`cal-agent:${deviceId}`, CAL_LIMITS.agentEventsPerHour, 3600_000)) throw new Error(`at most ${CAL_LIMITS.agentEventsPerHour} calendar tasks per hour from one device`);
      const target = validTarget({ ...(p.target as object), dev: deviceId }); // a device can only queue work for itself
      const ctx = p.context && typeof p.context === "object" ? { dev: deviceId, thread: (p.context as Record<string, unknown>).thread } : undefined;
      const input = validateEventInput({ ...p, target, ...(ctx ? { context: ctx } : {}) });
      if (!input || !target) throw new Error("invalid calendar task");
      const ev = await saveEvent(dev.owner_id, input, "agent");
      audit(dev.owner_id, "calendar_task_by_agent", `${ev.title} on ${dev.name}`.slice(0, 200));
      return ev;
    }
    case "calendar.list":
      return db.query<EventRow, [number]>("SELECT * FROM calendar_events WHERE user_id = ? ORDER BY COALESCE(next_at, at) LIMIT 500").all(dev.owner_id).filter(mine).map(toEvent)
        .map(({ prompt, ...e }) => ({ ...e, prompt: prompt.slice(0, 300) }));
    case "calendar.queue":
      return db.query<JobRow, [string, number]>("SELECT * FROM calendar_jobs WHERE dev = ? AND (state NOT IN ('done', 'failed', 'cancelled') OR created_at > ?) ORDER BY created_at DESC LIMIT 50").all(deviceId, now() - 86400_000).map(toJob);
    case "calendar.cancel": {
      const e = typeof p.id === "string" ? eventRow(p.id) : null;
      if (!e || e.user_id !== dev.owner_id || !mine(e)) throw new Error("unknown task on this device");
      deleteEvent(dev.owner_id, e.id);
      return { ok: true };
    }
    // ---- end-to-end encrypted channels between this account's devices (daemon/peer.ts) ----
    // The server is only the post office: it checks that both devices belong to the same account, is told nothing about what is inside, and
    // forwards opaque blobs. Neither side trusts it: each device signs its half of the handshake with a key the server does not have.
    case "peer.key": { // another device of this account: its id, name and the public key it reported (the asker checks it against what it remembers)
      if (!hit(`peer-key:${deviceId}`, 120, 60_000)) throw new Error("slow down");
      const rows = typeof p.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.id)
        ? db.query<{ id: string; name: string; idpk: string }, [number, string]>("SELECT id, name, idpk FROM devices WHERE owner_id = ? AND id = ?").all(dev.owner_id, p.id)
        : typeof p.name === "string" && p.name.length <= 100
          ? db.query<{ id: string; name: string; idpk: string }, [number, string]>("SELECT id, name, idpk FROM devices WHERE owner_id = ? AND name = ? COLLATE NOCASE").all(dev.owner_id, p.name)
          : [];
      if (rows.length !== 1) throw new Error(rows.length ? `more than one device is named "${String(p.name).slice(0, 60)}"` : "no such device on this account");
      return rows[0]!;
    }
    case "peer.open": {
      if (!hit(`peer-open:${deviceId}`, 120, 3600_000)) throw new Error("at most 120 encrypted channels per hour from one device");
      const to = typeof p.to === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.to) ? p.to : "";
      const t = to ? db.query<{ id: string; name: string }, [string, number]>("SELECT id, name FROM devices WHERE id = ? AND owner_id = ?").get(to, dev.owner_id) : null;
      if (!t || t.id === deviceId) throw new Error("no such device on this account");
      if (!deps!.online(t.id)) throw new Error(`${t.name} is offline`);
      const valid = validateRpc("peer.open", { from: deviceId, offer: p.offer, sig: p.sig }); // its shape only: the contents are not the server's business (and not readable)
      if (!valid) throw new Error("invalid channel request");
      audit(dev.owner_id, "peer_channel_opened", `${dev.name} opened an encrypted channel to ${t.name}`.slice(0, 200)); // that it happened, never what is in it
      const r = await deps!.call(t.id, "peer.open", valid, 30_000);
      if (!r.ok) throw new Error(r.error === "invalid request" ? `${t.name} runs an older Doroko without encrypted channels` : r.error ?? "failed");
      return r.result;
    }
    case "peer.rpc": {
      if (!hit(`peer-rpc:${deviceId}`, 600, 3600_000)) throw new Error("slow down");
      const to = typeof p.to === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.to) ? p.to : "";
      const t = to ? db.query<{ id: string; name: string }, [string, number]>("SELECT id, name FROM devices WHERE id = ? AND owner_id = ?").get(to, dev.owner_id) : null;
      if (!t || t.id === deviceId) throw new Error("no such device on this account");
      if (!deps!.online(t.id)) throw new Error(`${t.name} is offline`);
      const valid = validateRpc("peer.rpc", { from: deviceId, env: p.env });
      if (!valid) throw new Error("invalid channel message");
      const r = await deps!.call(t.id, "peer.rpc", valid, 170_000);
      if (!r.ok) throw new Error(r.error ?? "failed");
      return r.result;
    }
    case "notes.remote": { // an agent reading notes on another of the owner's devices; the person approved it on the asking device
      if (!hit(`notes-remote:${deviceId}`, 60, 60_000)) throw new Error("slow down");
      const query = validNotesQuery(p.query);
      if (!query) throw new Error("invalid notes request");
      const { name, target } = otherDevice(dev, deviceId, p.device);
      audit(dev.owner_id, "notes_read_by_agent", `${dev.name} read notes on ${name} (${query.op})`.slice(0, 200));
      const r = await deps!.call(target, "notes.query", query, 15_000);
      if (!r.ok) throw new Error(r.error === "invalid request" ? `${name} runs an older Doroko without shared notes` : r.error ?? "failed");
      return r.result;
    }
    case "remote.p2p": { // direct WebRTC DataChannel signaling between two of the owner's devices
      if (!hit(`p2p-remote:${deviceId}`, 30, 60_000)) throw new Error("slow down");
      const valid = validateRpc("remote.p2p", { sdp: p.sdp });
      if (!valid) throw new Error("invalid WebRTC P2P offer");
      const { name, target } = otherDevice(dev, deviceId, p.device);
      audit(dev.owner_id, "p2p_signal_by_agent", `${dev.name} opened P2P file channel to ${name}`.slice(0, 200));
      const r = await deps!.call(target, "remote.p2p", valid, 15_000);
      if (!r.ok) throw new Error(r.error === "invalid request" ? `${name} runs an older Doroko without P2P file transfer` : r.error ?? "failed");
      return r.result;
    }
    case "remote.fs": { // workspace read/tree/find and chunked relay fallback on another of the owner's devices
      if (!hit(`fs-remote:${deviceId}`, 120, 60_000)) throw new Error("slow down");
      const { device: _d, ...rest } = p;
      const valid = validateRpc("remote.fs", rest);
      if (!valid) throw new Error("invalid remote file request");
      const { name, target } = otherDevice(dev, deviceId, p.device);
      if (valid.op !== "chunk" || valid.offset === 0) {
        audit(dev.owner_id, "remote_files_by_agent", `${dev.name} read ${valid.op} on ${name}:${valid.ws}`.slice(0, 200));
      }
      const r = await deps!.call(target, "remote.fs", valid, 25_000);
      if (!r.ok) throw new Error(r.error === "invalid request" ? `${name} runs an older Doroko without remote file access` : r.error ?? "failed");
      return r.result;
    }
    case "device.audit": { // update / integrity events reported by a device (allowlisted event names only)
      const ALLOWED = new Set(["update_signature_failed", "update_success", "update_rollback", "release_key_changed"]);
      if (typeof p.event !== "string" || !ALLOWED.has(p.event)) throw new Error("invalid audit event");
      const detail = typeof p.detail === "string" ? p.detail.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 180) : "";
      audit(dev.owner_id, p.event, `${dev.name}: ${detail}`.slice(0, 200));
      return { ok: true };
    }
    case "devices.remote": { // the owner's devices and their workspaces, for an agent the person approved on its own device
      if (!hit(`devices-remote:${deviceId}`, 30, 60_000)) throw new Error("slow down");
      if (!deps) throw new Error("the server is starting; try again shortly");
      audit(dev.owner_id, "devices_listed_by_agent", `${dev.name} listed the account's devices`.slice(0, 200));
      const rows = db.query<{ id: string; name: string; os: string; arch: string; version: string | null; last_seen: number | null }, [number]>("SELECT id, name, os, arch, version, last_seen FROM devices WHERE owner_id = ? ORDER BY name LIMIT 50").all(dev.owner_id);
      return await Promise.all(rows.map(async (d) => {
        const online = deps!.online(d.id);
        let workspaces: { id: string; name: string }[] | undefined;
        if (online) {
          try {
            const r = await deps!.call(d.id, "ws.list", {}, 8_000);
            if (r.ok && Array.isArray(r.result)) workspaces = (r.result as { id?: unknown; name?: unknown }[]).filter((w) => typeof w.id === "string" && typeof w.name === "string").slice(0, 50).map((w) => ({ id: String(w.id).slice(0, 64), name: String(w.name).slice(0, 100) }));
          } catch { /* listed without workspaces */ }
        }
        return { name: d.name, os: d.os, arch: d.arch, version: d.version ?? "", online, lastSeen: d.last_seen ?? 0, self: d.id === deviceId, ...(workspaces ? { workspaces } : {}) };
      }));
    }
    case "conversations.remote": { // the same for conversations: list them, or read one as a transcript
      if (!hit(`conv-remote:${deviceId}`, 60, 60_000)) throw new Error("slow down");
      const { name, target } = otherDevice(dev, deviceId, p.device);
      if (p.op === "list") {
        audit(dev.owner_id, "conversations_read_by_agent", `${dev.name} listed conversations on ${name}`.slice(0, 200));
        const r = await deps!.call(target, "chat.threads", {}, 15_000);
        if (!r.ok) throw new Error(r.error ?? "failed");
        const limit = typeof p.limit === "number" && p.limit >= 1 && p.limit <= 50 ? Math.floor(p.limit) : 20;
        const names = new Map<string, string>(); // workspace ids to names, when the device says them
        try { const w = await deps!.call(target, "ws.list", {}, 8_000); if (w.ok && Array.isArray(w.result)) for (const x of w.result as { id?: unknown; name?: unknown }[]) if (typeof x.id === "string" && typeof x.name === "string") names.set(x.id, x.name.slice(0, 100)); } catch { /* ids stay */ }
        return (r.result as { id: string; title: string; agent: string; ws: string; turns: number; updatedAt: number; handedOver?: unknown }[])
          .filter((t) => t.turns > 0 && !t.handedOver).slice(0, limit).map((t) => ({ id: t.id, title: t.title, agent: t.agent, ws: names.get(t.ws) ?? t.ws, turns: t.turns, updatedAt: t.updatedAt }));
      }
      if (p.op === "read") {
        const max = typeof p.max === "number" && Number.isInteger(p.max) && p.max >= 1000 && p.max <= CAL_LIMITS.context ? p.max : null;
        if (typeof p.thread !== "string" || !/^[0-9a-f]{16}$/.test(p.thread) || max === null) throw new Error("invalid conversation request");
        audit(dev.owner_id, "conversations_read_by_agent", `${dev.name} read a conversation on ${name}`.slice(0, 200));
        const r = await deps!.call(target, "chat.transcript", { thread: p.thread, max }, 15_000);
        if (!r.ok) throw new Error(r.error ?? "failed");
        return { text: String((r.result as { text?: unknown }).text ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").slice(0, max) };
      }
      throw new Error("invalid conversation request");
    }
    default: throw new Error("unknown request");
  }
}

// ---------------- handover ----------------
/** A device runs a few requests at a time and answers "device busy" before doing anything, so asking again is safe. */
async function patient(dev: string, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<RpcResult> {
  for (let i = 0; ; i++) {
    const r = await deps!.call(dev, method, params, timeoutMs);
    if (r.ok || r.error !== "device busy" || i >= 8) return r;
    await Bun.sleep(150 * (i + 1));
  }
}

const HANDOVER_PROMPT = "You have taken over this conversation. Review where the previous agent left off, say in a few lines what state the work is in, then continue it.";

async function handover(userId: number, raw: unknown, ip: string) {
  if (!deps) throw new CalError(503, "the calendar is not running");
  const h = validateHandover(raw);
  if (!h) throw new CalError(400, "invalid handover");
  const fromDev = ownsDevice(userId, h.from.dev), toDev = ownsDevice(userId, h.to.dev);
  if (!fromDev || !toDev) throw new CalError(404, "that device is not available to this account");
  for (const [d, row] of [[h.from.dev, fromDev], [h.to.dev, toDev]] as const) {
    if (!deps.online(d)) throw new CalError(409, `${row.name} is offline`);
    if (row.protocol < MIN_PROTOCOL) throw new CalError(409, `update the daemon on ${row.name} first`);
  }
  const ok = <T>(r: RpcResult, what: string): T => { if (!r.ok) throw new CalError(422, `${what}: ${r.error ?? "device error"}`); return r.result as T; };
  // 1. stop it where it is, and wait for the reply to end (a fork leaves the source running and copies its finished replies)
  if (!h.fork) await deps.call(h.from.dev, "chat.stop", { thread: h.from.thread });
  for (let i = 0; !h.fork && i < 20; i++) {
    const r = await deps.call(h.from.dev, "chat.thread", { thread: h.from.thread, rev: 1e9 }, 10_000);
    const meta = ok<{ thread: { running: boolean; handedOver?: unknown } }>(r, "could not read the conversation").thread;
    if (meta.handedOver) throw new CalError(409, "that conversation was already handed over");
    if (!meta.running) break;
    if (i === 19) throw new CalError(409, "the agent did not stop; try again in a moment");
    await Bun.sleep(500);
  }
  // 2. its history, from the source
  const exp = ok<{ title: string; agent: string; device: string; workspace: string; turns: number; bundle: string }>(await deps.call(h.from.dev, "chat.export", { thread: h.from.thread, ...(h.fork ? { fork: true } : {}) }, 60_000), "could not export the conversation");
  if (typeof exp.bundle !== "string" || exp.bundle.length > Math.ceil(CAL_LIMITS.handover * 4 / 3) + 16) throw new CalError(413, "the conversation is too large to hand over");
  // 3. to the target, in pieces
  const upload = hex(), total = Math.max(1, Math.ceil(exp.bundle.length / CAL_LIMITS.chunk));
  if (total > 100) throw new CalError(413, "the conversation is too large to hand over");
  for (let seq = 0; seq < total; seq++)
    ok(await patient(h.to.dev, "chat.import.chunk", { upload, seq, total, data: exp.bundle.slice(seq * CAL_LIMITS.chunk, (seq + 1) * CAL_LIMITS.chunk) }), "could not send the history");
  const agentLabel: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "opencode", antigravity: "Antigravity CLI" };
  const imp = ok<{ id: string; title: string }>(await patient(h.to.dev, "chat.import", {
    ws: h.to.ws, upload, agent: h.to.agent, ...(h.to.model ? { model: h.to.model } : {}), ...(h.to.effort ? { effort: h.to.effort } : {}),
    from: { agent: (agentLabel[exp.agent] ?? exp.agent).slice(0, 40), device: fromDev.name.slice(0, 64), workspace: String(exp.workspace).slice(0, 128), title: String(exp.title).slice(0, 80), ...(h.fork ? { fork: true } : {}) },
  }, 60_000), "could not create the conversation on the target");
  if (h.fork) { // the source stays as it is; the copy waits for your next message unless instructions came with it
    const job = h.note ? enqueue(userId, { kind: "handover", title: `Fork: ${imp.title}`.slice(0, 120), prompt: h.note, target: { ...h.to, thread: imp.id }, priority: 10 }) : null;
    audit(userId, "agent_fork", `${fromDev.name} → ${toDev.name} (${h.to.agent})`, ip);
    return { thread: imp.id, dev: h.to.dev, ws: h.to.ws, ...(job ? { job: job.id } : {}), turns: exp.turns, sourceMarked: true, fork: true };
  }
  // 4. the source is marked (or removed); 5. a job briefs the new agent and carries on
  const marked = await patient(h.from.dev, "chat.handedover", { thread: h.from.thread, to: { dev: h.to.dev, device: toDev.name, ws: h.to.ws, thread: imp.id, agent: h.to.agent }, remove: h.removeSource });
  // work already planned for this conversation follows it to the new agent
  const moved = JSON.stringify({ ...h.to, thread: imp.id });
  const follows = (target: string) => { const x = JSON.parse(target) as Target; return x.dev === h.from.dev && x.thread === h.from.thread; };
  for (const e of db.query<EventRow, [number]>("SELECT * FROM calendar_events WHERE user_id = ? AND next_at IS NOT NULL").all(userId))
    if (follows(e.target)) db.query("UPDATE calendar_events SET target = ?, updated_at = ? WHERE id = ?").run(moved, now(), e.id);
  for (const j of db.query<JobRow, [number]>("SELECT * FROM calendar_jobs WHERE user_id = ? AND state IN ('queued', 'waiting')").all(userId))
    if (follows(j.target)) db.query("UPDATE calendar_jobs SET target = ?, dev = ? WHERE id = ?").run(moved, h.to.dev, j.id);
  const job = enqueue(userId, { kind: "handover", title: `Handover: ${imp.title}`.slice(0, 120), prompt: h.note || HANDOVER_PROMPT, target: { ...h.to, thread: imp.id }, priority: 10 });
  audit(userId, "agent_handover", `${fromDev.name} → ${toDev.name} (${h.to.agent})`, ip);
  return { thread: imp.id, dev: h.to.dev, ws: h.to.ws, job: job.id, turns: exp.turns, sourceMarked: marked.ok };
}

// ---------------- the dashboard API ----------------
/** Live busy state of each online agent device, for the queue view (one short request per device). */
async function busyOf(dev: string): Promise<{ mode: string; ws: string } | null> {
  if (!deps?.online(dev)) return null;
  const r = await deps.call(dev, "agent.status", {}, 5000);
  return r.ok && r.result && typeof r.result === "object" ? r.result as { mode: string; ws: string } : null;
}

export async function handleCalendar(req: Request, s: Session, path: string, ip: string): Promise<Response | null> {
  try {
    const m = req.method;
    if (path === "/api/calendar" && m === "GET") {
      const events = db.query<EventRow, [number]>("SELECT * FROM calendar_events WHERE user_id = ? ORDER BY COALESCE(next_at, at) LIMIT 500").all(s.userId).map(toEvent);
      const jobs = db.query<JobRow, [number, number]>("SELECT * FROM calendar_jobs WHERE user_id = ? AND (state NOT IN ('done', 'failed', 'cancelled') OR created_at > ?) ORDER BY created_at DESC LIMIT 300")
        .all(s.userId, now() - 30 * 86400_000).map(toJob);
      return json({ events, jobs });
    }
    if (path === "/api/calendar" && m === "POST") {
      if (!hit(`cal:${s.userId}`, 60, 60_000)) return err(429, "slow down");
      const input = validateEventInput(await readJson(req));
      if (!input) return err(400, "invalid event");
      const ev = await saveEvent(s.userId, input, "user");
      audit(s.userId, "calendar_event_created", ev.title, ip);
      return json(ev);
    }
    const one = /^\/api\/calendar\/([0-9a-f]{16})(\/run)?$/.exec(path);
    if (one) {
      const e = eventRow(one[1]!);
      if (!e || e.user_id !== s.userId) return err(404, "unknown event");
      if (one[2] && m === "POST") { // run now, whatever its schedule
        const meta = e.context_meta ? JSON.parse(e.context_meta) as CalEvent["context"] : undefined;
        const ctx = db.query<{ context_text: string | null }, [string]>("SELECT context_text FROM calendar_events WHERE id = ?").get(e.id);
        return json(enqueue(s.userId, { eventId: e.id, kind: "task", title: e.title, prompt: e.prompt, target: JSON.parse(e.target), contextText: ctx?.context_text, contextTitle: meta?.title, priority: 5 }));
      }
      if (m === "PATCH") {
        const input = validateEventInput(await readJson(req));
        if (!input) return err(400, "invalid event");
        return json(await saveEvent(s.userId, input, e.created_by === "agent" ? "agent" : "user", e));
      }
      if (m === "DELETE") { deleteEvent(s.userId, e.id); audit(s.userId, "calendar_event_deleted", e.title, ip); return json({ ok: true }); }
    }
    if (path === "/api/queue" && m === "GET") {
      const devices = db.query<{ id: string; name: string }, [number]>("SELECT id, name FROM devices WHERE owner_id = ? ORDER BY name").all(s.userId);
      const jobs = db.query<JobRow, [number, number]>("SELECT * FROM calendar_jobs WHERE user_id = ? AND (state NOT IN ('done', 'failed', 'cancelled') OR COALESCE(ended_at, created_at) > ?) ORDER BY priority DESC, created_at ASC")
        .all(s.userId, now() - 86400_000).map(toJob);
      const busy = new Map(await Promise.all(devices.map(async (d) => [d.id, await busyOf(d.id)] as const)));
      const lanes = new Map<string, AgentQueue>();
      for (const j of jobs) {
        const d = devices.find((x) => x.id === j.target.dev);
        if (!d) continue;
        const k = `${d.id}/${j.target.agent}`;
        if (!lanes.has(k)) lanes.set(k, { dev: d.id, device: d.name, online: !!deps?.online(d.id), agent: j.target.agent, busy: busy.get(d.id) ?? null, jobs: [] });
        lanes.get(k)!.jobs.push(j);
      }
      return json([...lanes.values()]);
    }
    const q = /^\/api\/queue\/([0-9a-f]{16})\/(cancel|retry|top)$/.exec(path);
    if (q && m === "POST") {
      const j = jobRow(q[1]!);
      if (!j || j.user_id !== s.userId) return err(404, "unknown job");
      if (q[2] === "cancel") {
        if (!["queued", "waiting"].includes(j.state)) return err(409, j.state === "running" ? "it is already running: stop it in its conversation" : `it is already ${j.state}`);
        setJob(j.id, { state: "cancelled", ended_at: now() });
      } else if (q[2] === "retry") {
        if (!["failed", "cancelled", "waiting"].includes(j.state)) return err(409, `it is ${j.state}`);
        setJob(j.id, { state: "queued", attempts: 0, next_try_at: now(), last_error: null, ended_at: null, created_at: now() } as any);
        hold.delete(j.dev);
        queueMicrotask(() => void tick());
      } else {
        if (!["queued", "waiting"].includes(j.state)) return err(409, `it is ${j.state}`);
        const top = db.query<{ p: number | null }, [string]>("SELECT MAX(priority) AS p FROM calendar_jobs WHERE dev = ? AND state IN ('queued', 'waiting')").get(j.dev)?.p ?? 0;
        setJob(j.id, { priority: top + 1, next_try_at: now() });
        hold.delete(j.dev);
        queueMicrotask(() => void tick());
      }
      return json(toJob(jobRow(j.id)!));
    }
    if (path === "/api/handover" && m === "POST") {
      if (!hit(`handover:${s.userId}`, 10, 60_000)) return err(429, "slow down");
      return json(await handover(s.userId, await readJson(req), ip));
    }
    return null;
  } catch (e) {
    if (e instanceof CalError) return err(e.status, e.message);
    throw e;
  }
}

/** For tests. */
export const _internal = { enqueue, expandDue, jobRow, eventRow };
