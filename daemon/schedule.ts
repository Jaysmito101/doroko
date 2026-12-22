import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { CAL_LIMITS, nextAfter, retryDelay, validTarget, type CalEvent, type Job, type Target } from "../shared/calendar.ts";
import * as chat from "./agentchat.ts";
import { loadConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { sendNotice } from "./uplink.ts";

/**
 * This device's own calendar and agent queue. Tasks for an agent here live HERE, not on the server: the dashboard reads and edits them over
 * its direct, end-to-end encrypted channel (shared/rtcrpc.ts), an agent here schedules its own follow-ups locally, and another of the
 * owner's devices can queue work here over the encrypted device-to-device channel (daemon/peer.ts). The server never sees a task.
 *
 *   event   a task at a time (once, or every N minutes) for one agent in one workspace: continue a conversation or start a fresh one,
 *           optionally with another conversation's transcript as context (given when the task was made, kept here).
 *   job     an event that came due (or a handover's briefing) waiting in the queue. It starts when the agent can take it; a busy device makes
 *           it wait (up to a day); a failed start is retried with growing pauses, then the job fails and the person is told. When the
 *           conversation it should continue is gone, it starts a fresh one.
 */
/**
 * What the queue needs from the rest of the daemon. Tests stand in for these with _setDeps() rather than mocking the modules, which in Bun
 * would replace them for every later test file in the same run.
 */
type Deps = { chat: Pick<typeof chat, "send" | "stop" | "onJobEnded" | "list">; sendNotice: typeof sendNotice };
let deps: Deps = { chat, sendNotice };
/** For tests. */
export function _setDeps(d: Partial<Deps>) { deps = { ...deps, ...d }; }

type Ev = CalEvent & { contextText?: string; failStreak?: number };
type Jb = Job & { contextText?: string; contextTitle?: string };
type Store = { v: 1; events: Ev[]; jobs: Jb[] };
const MAX_JOBS = 300, KEEP_DONE_MS = 7 * 86400_000, TICK_MS = 5000;
/** The task's workspace is no longer on this device: no retry can help. */
const GONE = /unknown workspace/i;
/** A repeating task whose runs keep failing is switched off after this many in a row, instead of failing (and notifying) every few minutes. */
const PAUSE_AFTER = 3;
const RECONCILE_MS = 60_000;

let store: Store | null = null;
let logger: Logger | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const file = () => join(configDir(), "schedule.json");
const id = () => randomBytes(8).toString("hex");
const configured = () => { try { return loadConfig().deviceId || undefined; } catch { return undefined; } };
const me = () => configured() ?? "this-device";

function load(): Store {
  if (store) return store;
  try {
    const j = JSON.parse(readFileSync(file(), "utf8"));
    store = j?.v === 1 && Array.isArray(j.events) && Array.isArray(j.jobs) ? j : { v: 1, events: [], jobs: [] };
  } catch { store = { v: 1, events: [], jobs: [] }; }
  for (const j of store!.jobs) if (j.state === "delivering") j.state = "waiting"; // a restart mid-start: try again (a started job is recognised)
  // Every task here runs here. Ones stamped with another id were made before this device was paired again: they are this device's now,
  // so the dashboard can name, change and delete them (it sends those to the id it sees).
  const self = configured();
  let moved = 0;
  if (self) for (const x of [...store!.events, ...store!.jobs]) if (x.target?.dev !== self) { x.target = { ...x.target, dev: self }; moved++; }
  if (moved) save();
  return store!;
}
function saveNow() {
  if (!store) return;
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = file() + ".tmp";
  writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, file());
}
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 300); }

const view = (e: Ev): CalEvent => { const { contextText: _t, failStreak: _f, ...rest } = e; return rest; };
const jobView = (j: Jb): Job => { const { contextText: _t, contextTitle: _c, ...rest } = j; return rest; };

export function start(l: Logger) {
  logger = l; load();
  reconcile(Date.now(), true); // a reply that was running when the device stopped never reports its end
  deps.chat.onJobEnded(ended);
  clearInterval(timer);
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
}
export function stop() { clearInterval(timer); timer = undefined; clearTimeout(saveTimer); saveNow(); }

// ---------------- editing (the dashboard, an agent here, another of the owner's devices) ----------------
export type EventIn = { id?: string; title: string; notes: string; prompt: string; target: Omit<Target, "dev">; at: number; every?: number; enabled: boolean;
  context?: { dev: string; thread: string; title: string; text: string }; createdBy?: "user" | "agent" };

export function list() { const s = load(); return { events: s.events.map(view), jobs: s.jobs.map(jobView).sort((a, b) => b.createdAt - a.createdAt) }; }

export function saveEvent(input: EventIn): CalEvent {
  const s = load();
  const target = validTarget({ ...input.target, dev: me() });
  if (!target) throw new Error("invalid target");
  const now = Date.now();
  const old = input.id ? s.events.find((e) => e.id === input.id) : undefined;
  if (input.id && !old) throw new Error("no such task on this device");
  if (!old && s.events.length >= CAL_LIMITS.events) throw new Error(`at most ${CAL_LIMITS.events} tasks on one device`);
  const ctx = input.context ? { dev: input.context.dev, thread: input.context.thread, title: input.context.title.slice(0, 120), chars: input.context.text.length } : old?.context;
  const ev: Ev = {
    id: old?.id ?? id(), title: input.title || input.prompt.split("\n")[0]!.slice(0, 60), notes: input.notes, prompt: input.prompt, target, at: input.at,
    ...(input.every ? { every: input.every } : {}), nextAt: input.enabled ? nextAfter(input.at, input.every, now - 1) ?? (input.at <= now && !old?.runs ? now : null) : null,
    enabled: input.enabled, ...(ctx ? { context: ctx } : {}), createdBy: input.createdBy ?? old?.createdBy ?? "user",
    createdAt: old?.createdAt ?? now, updatedAt: now, runs: old?.runs ?? 0, ...(old?.lastRun ? { lastRun: old.lastRun } : {}),
    ...(input.context ? { contextText: input.context.text.slice(0, CAL_LIMITS.context) } : old?.contextText ? { contextText: old.contextText } : {}),
  };
  s.events = old ? s.events.map((e) => (e.id === ev.id ? ev : e)) : [...s.events, ev];
  save(); queueMicrotask(() => void tick());
  return view(ev);
}

export function deleteEvent(eventId: string) {
  const s = load();
  s.events = s.events.filter((e) => e.id !== eventId);
  for (const j of s.jobs) if (j.eventId === eventId && (j.state === "queued" || j.state === "waiting")) { j.state = "cancelled"; j.endedAt = Date.now(); }
  save();
  return { ok: true };
}

/** A job straight into the queue (a handover's briefing, or a "run now"). */
export function enqueue(j: { kind: "task" | "handover"; title: string; prompt: string; target: Omit<Target, "dev">; priority?: number; eventId?: string; contextText?: string; contextTitle?: string }): Job {
  const s = load();
  const target = validTarget({ ...j.target, dev: me() });
  if (!target) throw new Error("invalid target");
  const now = Date.now();
  const job: Jb = { id: id(), ...(j.eventId ? { eventId: j.eventId } : {}), kind: j.kind, title: j.title.slice(0, 120), prompt: j.prompt, target, state: "queued", attempts: 0, nextTryAt: now,
    priority: j.priority ?? 0, createdAt: now, hasContext: !!j.contextText, ...(j.contextText ? { contextText: j.contextText, contextTitle: j.contextTitle ?? "" } : {}) };
  s.jobs.push(job);
  prune(now); save(); queueMicrotask(() => void tick());
  return jobView(job);
}

export function jobAction(jobId: string, action: "cancel" | "retry" | "top") {
  const s = load(), j = s.jobs.find((x) => x.id === jobId);
  if (!j) throw new Error("no such job on this device");
  const now = Date.now();
  if (action === "cancel") {
    if (j.state === "running" && j.thread) { try { deps.chat.stop(logger!, j.thread); } catch { /* already gone */ } }
    if (j.state !== "done" && j.state !== "failed") { j.state = "cancelled"; j.endedAt = now; }
  } else if (action === "retry") {
    if (j.state !== "failed" && j.state !== "cancelled") throw new Error("only a failed or cancelled job can be retried");
    Object.assign(j, { state: "queued", attempts: 0, nextTryAt: now }); delete j.lastError; delete j.endedAt;
  } else {
    if (j.state !== "queued" && j.state !== "waiting") throw new Error("only a waiting job can be moved to the front");
    j.priority = Math.max(0, ...s.jobs.map((x) => x.priority)) + 1; j.nextTryAt = now;
  }
  save(); queueMicrotask(() => void tick());
  return jobView(j);
}

// ---------------- running ----------------
function prune(now: number) {
  const s = load();
  s.jobs = s.jobs.filter((j) => !(["done", "failed", "cancelled"].includes(j.state) && now - (j.endedAt ?? j.createdAt) > KEEP_DONE_MS));
  if (s.jobs.length > MAX_JOBS) { const ended = s.jobs.filter((j) => ["done", "failed", "cancelled"].includes(j.state)).sort((a, b) => a.createdAt - b.createdAt); const drop = new Set(ended.slice(0, s.jobs.length - MAX_JOBS).map((j) => j.id)); s.jobs = s.jobs.filter((j) => !drop.has(j.id)); }
}

function expandDue(now: number) {
  const s = load();
  for (const e of s.events) {
    if (!e.enabled || e.nextAt === null || e.nextAt > now) continue;
    const pending = s.jobs.some((j) => j.eventId === e.id && (j.state === "queued" || j.state === "waiting" || j.state === "delivering"));
    if (!pending) { // a repeating task that is still waiting from last time does not pile up
      enqueue({ kind: "task", title: e.title, prompt: e.prompt, target: e.target, eventId: e.id, ...(e.contextText ? { contextText: e.contextText, contextTitle: e.context?.title ?? "" } : {}) });
      e.runs++; e.lastRun = now;
    }
    e.nextAt = e.every ? nextAfter(e.at, e.every, now) : null;
    if (!e.every) e.enabled = false;
    save();
  }
}

const BUSY = /still answering|too many agent runs|busy/i;
const notice = (j: Jb, title: string, body: string) => {
  try { deps.sendNotice({ ws: j.target.ws, ...(j.thread ? { thread: j.thread } : {}), kind: "schedule", level: "error", title: title.slice(0, 120), body: body.slice(0, 1000) }); } catch { /* not connected: the queue shows it */ }
};
function fail(j: Jb, why: string) {
  j.state = "failed"; j.lastError = why.slice(0, 400); j.endedAt = Date.now();
  logger?.warn(`scheduled job ${j.id} failed: ${why.slice(0, 200)}`);
  const e = j.eventId ? load().events.find((x) => x.id === j.eventId) : undefined;
  if (!e?.every) return notice(j, `Task did not run: ${j.title}`, why);
  // A repeating task: one notice when it is switched off, not one per run.
  e.failStreak = (e.failStreak ?? 0) + 1;
  if (!GONE.test(why) && e.failStreak < PAUSE_AFTER) return;
  e.enabled = false; e.nextAt = null; e.paused = GONE.test(why) ? "its workspace is no longer on this device" : `its last ${e.failStreak} runs failed (${why.slice(0, 200)})`;
  logger?.warn(`scheduled task ${e.id} paused: ${e.paused}`);
  notice(j, `Task paused: ${j.title}`, `Paused because ${e.paused}. Edit it to choose another workspace or turn it back on, or delete it.`);
}

/**
 * Running jobs whose reply is no longer running (the device restarted mid-reply, or the conversation was deleted) are closed off with what
 * the conversation says, so a job never shows "running" forever.
 */
let lastReconcile = 0;
function reconcile(now: number, all = false) {
  if (!all && now - lastReconcile < RECONCILE_MS) return;
  lastReconcile = now;
  const s = load();
  const running = s.jobs.filter((j) => j.state === "running" && (all || now - (j.startedAt ?? j.createdAt) > RECONCILE_MS));
  if (!running.length) return;
  let threads: { id: string; running: boolean; last?: string }[];
  try { threads = deps.chat.list(); } catch { return; }
  for (const j of running) {
    const t = threads.find((x) => x.id === j.thread);
    if (t?.running) continue;
    j.endedAt = now;
    if (!t) { j.state = "cancelled"; j.lastError = "its conversation was deleted"; }
    else if (t.last === "done") j.state = "done";
    else { j.state = "failed"; j.lastError = all ? "the device stopped during the reply" : "the reply ended with an error"; }
  }
  save();
}

function startJob(j: Jb) {
  const now = Date.now();
  if (now - j.createdAt > CAL_LIMITS.busyWaitHours * 3600_000) return fail(j, `waited more than ${CAL_LIMITS.busyWaitHours} hours for the agent (${j.lastError ?? "it was busy"})`);
  j.state = "delivering";
  const args = { ws: j.target.ws, agent: j.target.agent, prompt: j.prompt, job: j.id, origin: j.kind === "handover" ? "handover" as const : "queue" as const,
    ...(j.target.model ? { model: j.target.model } : {}), ...(j.target.effort ? { effort: j.target.effort } : {}),
    ...(j.contextText ? { context: j.contextText, contextTitle: j.contextTitle ?? "" } : {}) };
  try {
    let r: { id: string; turn: string };
    try { r = deps.chat.send(logger!, { ...args, ...(j.target.thread ? { thread: j.target.thread } : {}) }); }
    catch (e) { if (!j.target.thread || !/unknown thread/.test((e as Error).message)) throw e; r = deps.chat.send(logger!, args); } // the conversation is gone: a fresh one
    Object.assign(j, { state: "running", thread: r.id, turn: r.turn, startedAt: now });
    delete j.lastError;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (BUSY.test(why)) { j.state = "waiting"; j.lastError = why.slice(0, 400); j.nextTryAt = now + 30_000; return; } // nothing ran: not an attempt
    if (GONE.test(why)) return fail(j, why);
    j.attempts++;
    if (j.attempts >= CAL_LIMITS.maxAttempts) return fail(j, why);
    j.state = "waiting"; j.lastError = why.slice(0, 400); j.nextTryAt = now + retryDelay(j.attempts);
  }
}

/** The reply a job started has ended (called by daemon/agentchat.ts). */
function ended(jobId: string, state: "done" | "error" | "stopped", thread: string) {
  const s = load(), j = s.jobs.find((x) => x.id === jobId);
  if (!j || j.state === "cancelled") return;
  j.thread = thread; j.endedAt = Date.now();
  if (state === "done") { j.state = "done"; const e = j.eventId ? s.events.find((x) => x.id === j.eventId) : undefined; if (e) delete e.failStreak; }
  else if (state === "stopped") { j.state = "cancelled"; j.lastError = "stopped"; }
  else fail(j, "the agent's reply ended with an error (see the conversation)");
  save();
}

let ticking = false;
export async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const s = load(), now = Date.now();
    reconcile(now);
    expandDue(now);
    const ready = s.jobs.filter((j) => (j.state === "queued" || j.state === "waiting") && j.nextTryAt <= now).sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);
    for (const j of ready) startJob(j);
    if (ready.length) save();
  } catch (e) { logger?.warn(`schedule tick: ${(e as Error).message}`); }
  finally { ticking = false; }
}
