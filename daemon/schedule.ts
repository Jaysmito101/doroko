import { mkdirSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { BRIDGE_LIMITS, validateScheduleInput, type Schedule } from "../shared/bridge.ts";
import { writeAtomic } from "./atomicfile.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { agentPolicy, ownerPolicy } from "./policy.ts";
import { sendNotice } from "./uplink.ts";
import { notify } from "./watch.ts";

/**
 * Scheduled agent runs: a prompt sent to an agent at a time (once, or every N minutes), continuing a conversation or starting one.
 * Created by the person in the dashboard or by an agent through the bridge. Kept on the device so they survive restarts.
 * They only run while agent sessions are enabled and the device is not read-only; if the agent is busy, they wait and try again.
 */
const file = () => join(configDir(), "agent-schedules.json");
const HEX = /^[0-9a-f]{16}$/;
const TICK_MS = 20_000, BUSY_RETRY_MS = 60_000, BLOCKED_RETRY_MS = 15 * 60_000;

/** Starts the run; returns the conversation it went to. Set by main.ts (agent chat), so this module does not import it. */
type Runner = (s: Schedule) => { thread: string };
let runner: Runner | null = null;
let logger: Logger | null = null;
let timer: ReturnType<typeof setInterval> | undefined;

function read(): Schedule[] {
  try {
    const v = JSON.parse(readFileSync(file(), "utf8"));
    return Array.isArray(v) ? v.filter((s): s is Schedule => !!s && typeof s === "object" && HEX.test(s.id) && typeof s.prompt === "string" && typeof s.at === "number").slice(0, BRIDGE_LIMITS.schedules) : [];
  } catch { return []; }
}
function write(list: Schedule[]) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeAtomic(file(), JSON.stringify(list));
}
const changed = (ws: string) => notify(ws, "chat");

export function list(ws?: string): Schedule[] {
  return read().filter((s) => !ws || s.ws === ws).sort((a, b) => a.at - b.at);
}

export function create(input: Omit<Schedule, "id" | "createdBy" | "createdAt" | "runs">, by: "agent" | "user"): Schedule {
  const all = read();
  if (all.length >= BRIDGE_LIMITS.schedules) throw new Error(`at most ${BRIDGE_LIMITS.schedules} schedules per device; remove one first`);
  const s: Schedule = { ...input, id: randomBytes(8).toString("hex"), createdBy: by, createdAt: Date.now(), runs: 0 };
  write([...all, s]);
  changed(s.ws);
  return s;
}

/** schedule.save from the dashboard: create, or edit one (keeping its history). */
export function save(raw: Record<string, unknown>): Schedule {
  const p = validateScheduleInput(raw);
  if (!p) throw new Error("invalid schedule");
  if (!p.id) { const { id: _, ...rest } = p; return create(rest, "user"); }
  const all = read();
  const old = all.find((s) => s.id === p.id);
  if (!old) throw new Error("unknown schedule");
  const next: Schedule = { ...old, ...p, id: old.id, ...(p.every ? {} : { every: undefined }), ...(p.thread ? {} : { thread: undefined }) };
  write(all.map((s) => (s.id === old.id ? next : s)));
  changed(next.ws);
  return next;
}

export function remove(id: string) {
  const all = read();
  const s = all.find((x) => x.id === id);
  if (!s) throw new Error("unknown schedule");
  write(all.filter((x) => x.id !== id));
  changed(s.ws);
  return {};
}

/** Run one now (the dashboard's "Run now"). */
export function runNow(id: string) {
  const s = read().find((x) => x.id === id);
  if (!s) throw new Error("unknown schedule");
  return fire(s, true);
}

function update(id: string, patch: Partial<Schedule> | null) {
  const all = read();
  write(patch === null ? all.filter((s) => s.id !== id) : all.map((s) => (s.id === id ? { ...s, ...patch } : s)));
}

function fire(s: Schedule, manual = false): { thread: string } {
  if (!runner) throw new Error("scheduler is not running");
  if (!agentPolicy().enabled) throw new Error("agent sessions are disabled on this device");
  if (ownerPolicy().readOnly) throw new Error("this device is read-only for the dashboard");
  const r = runner(s); // throws when the agent is busy, the workspace is gone, ...
  const now = Date.now();
  let next: number | null = null;
  if (s.every) { next = s.at; while (next <= now) next += s.every * 60_000; }
  update(s.id, next === null && !manual ? null : { thread: r.thread, runs: s.runs + 1, lastRun: now, lastResult: "started", ...(next ? { at: next } : {}) });
  logger?.info(`schedule ${s.id} started a run in conversation ${r.thread}${manual ? " (run now)" : ""}`);
  changed(s.ws);
  return r;
}

function tick() {
  const now = Date.now();
  for (const s of read()) {
    if (!s.enabled || s.at > now) continue;
    try { fire(s); }
    catch (e) {
      const msg = (e as Error).message;
      const busy = /busy|too many agent runs|still answering/.test(msg);
      const gone = /unknown workspace|outside allowed|does not exist|not installed/.test(msg);
      if (gone && !s.every) {
        update(s.id, { enabled: false, lastResult: `not run: ${msg}`.slice(0, 200) });
        sendNotice({ ws: s.ws, kind: "schedule", level: "error", title: `Schedule "${s.title}" could not run`, body: msg.slice(0, 300) });
      } else update(s.id, { at: now + (busy ? BUSY_RETRY_MS : BLOCKED_RETRY_MS), lastResult: `${busy ? "waiting: " : "not run: "}${msg}`.slice(0, 200) });
      if (!busy) logger?.warn(`schedule ${s.id} could not run: ${msg.slice(0, 200)}`);
      changed(s.ws);
    }
  }
}

export function start(log: Logger, run: Runner) {
  logger = log; runner = run;
  clearInterval(timer);
  timer = setInterval(tick, TICK_MS);
  setTimeout(tick, 5000);
}
export function stop() { clearInterval(timer); timer = undefined; runner = null; }
