// The account calendar and agent queues: events (agent tasks at a time, once or repeating), the jobs they become in each agent's queue,
// and handovers (moving a conversation from one agent to another). Kept on the server, per account; validated on both ends.

const HEX16 = /^[0-9a-f]{16}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/;
const EFFORT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const CTRL = /[\x00-\x1f\x7f]/;
const CTRL_ML = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
export const AGENT_IDS = ["claude-code", "codex", "opencode", "antigravity"] as const;

export const CAL_LIMITS = {
  events: 500,          // per account
  title: 120,
  notes: 4000,
  prompt: 8000,
  context: 40_000,      // shared transcript snapshot, characters (it travels to the device in one message)
  handover: 2_000_000,  // a conversation's full history, bytes of JSON (sent to the target device in pieces)
  chunk: 40_000,        // base64 characters per piece
  minEvery: 5,
  maxEvery: 7 * 24 * 60,
  maxAttempts: 6,       // failed deliveries before a job gives up (a busy agent or an offline device does not count)
  busyWaitHours: 24,    // how long a job waits for a busy or offline agent before giving up
  agentEventsPerHour: 30,
} as const;

/** Where a task runs: an agent on a device, in a workspace, continuing a conversation or (no thread) starting a fresh one. */
export type Target = { dev: string; ws: string; agent: string; model?: string; effort?: string; thread?: string };

export type CalEvent = {
  id: string; title: string; notes: string;
  prompt: string; target: Target;
  /** First (or only) time, ms. */
  at: number;
  /** Repeat every N minutes. */
  every?: number;
  /** Next time it becomes a job; null when it will not run again. */
  nextAt: number | null;
  enabled: boolean;
  /** A snapshot of another conversation, given to the agent with the task. Only the description travels in lists. */
  context?: { dev: string; thread: string; title: string; chars: number };
  createdBy: "user" | "agent";
  createdAt: number; updatedAt: number; runs: number; lastRun?: number;
  /** Why the device switched it off by itself (its workspace is gone, or its runs kept failing). Saving it again clears this. */
  paused?: string;
};

export type JobState = "queued" | "delivering" | "running" | "waiting" | "done" | "failed" | "cancelled";
export type Job = {
  id: string; eventId?: string; kind: "task" | "handover"; title: string; prompt: string; target: Target;
  state: JobState; attempts: number; nextTryAt: number; lastError?: string;
  /** The conversation and reply it went to, once delivered. */
  thread?: string; turn?: string;
  priority: number; createdAt: number; startedAt?: number; endedAt?: number;
  hasContext: boolean;
};

/** One agent's queue, for the Queue view. */
export type AgentQueue = { dev: string; device: string; online: boolean; agent: string; busy: { mode: string; ws: string } | null; jobs: Job[] };

const line = (v: unknown, max: number, allowEmpty = false): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return (s || allowEmpty) && s.length <= max && !CTRL.test(s) ? s : null;
};
const text = (v: unknown, max: number, allowEmpty = false): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return (s || allowEmpty) && s.length <= max && !CTRL_ML.test(s) ? s : null;
};
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function validTarget(v: unknown): Target | null {
  if (!isObj(v)) return null;
  const { dev, ws, agent, model, effort, thread } = v;
  if (typeof dev !== "string" || !ID.test(dev) || typeof ws !== "string" || !ID.test(ws) || typeof agent !== "string" || !(AGENT_IDS as readonly string[]).includes(agent)) return null;
  if (model !== undefined && (typeof model !== "string" || !MODEL.test(model))) return null;
  if (effort !== undefined && (typeof effort !== "string" || !EFFORT.test(effort))) return null;
  if (thread !== undefined && (typeof thread !== "string" || !HEX16.test(thread))) return null;
  return { dev, ws, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(thread ? { thread } : {}) } as Target;
}

export type EventInput = { title: string; notes: string; prompt: string; target: Target; at: number; every?: number; enabled: boolean; context?: { dev: string; thread: string } };
/** An event from the dashboard (create or edit). `at` may be in the past: it runs as soon as possible. */
export function validateEventInput(p: unknown): EventInput | null {
  if (!isObj(p)) return null;
  const prompt = text(p.prompt, CAL_LIMITS.prompt);
  const title = line(p.title ?? "", CAL_LIMITS.title, true);
  const notes = text(p.notes ?? "", CAL_LIMITS.notes, true);
  const target = validTarget(p.target);
  const at = typeof p.at === "number" && Number.isSafeInteger(p.at) && p.at > 0 ? p.at : null;
  const every = p.every === undefined || p.every === null ? undefined : typeof p.every === "number" && Number.isInteger(p.every) && p.every >= CAL_LIMITS.minEvery && p.every <= CAL_LIMITS.maxEvery ? p.every : null;
  if (!prompt || title === null || notes === null || !target || !at || every === null || (p.enabled !== undefined && typeof p.enabled !== "boolean")) return null;
  let context: { dev: string; thread: string } | undefined;
  if (p.context !== undefined && p.context !== null) {
    if (!isObj(p.context) || typeof p.context.dev !== "string" || !ID.test(p.context.dev) || typeof p.context.thread !== "string" || !HEX16.test(p.context.thread)) return null;
    context = { dev: p.context.dev, thread: p.context.thread };
  }
  return { title: title || prompt.split("\n")[0]!.slice(0, 60), notes, prompt, target, at, ...(every ? { every } : {}), enabled: p.enabled !== false, ...(context ? { context } : {}) };
}

export type HandoverInput = { from: { dev: string; thread: string }; to: { dev: string; ws: string; agent: string; model?: string; effort?: string }; note: string; removeSource: boolean;
  /** Fork: copy the conversation to the target and leave the source as it is (still running, still usable, its plans stay with it). */
  fork: boolean };
export function validateHandover(p: unknown): HandoverInput | null {
  if (!isObj(p) || !isObj(p.from)) return null;
  const { dev, thread } = p.from;
  const to = validTarget(isObj(p.to) ? { ...p.to, thread: undefined } : null);
  const note = text(p.note ?? "", CAL_LIMITS.prompt, true);
  if (typeof dev !== "string" || !ID.test(dev) || typeof thread !== "string" || !HEX16.test(thread) || !to || note === null) return null;
  if (p.removeSource !== undefined && typeof p.removeSource !== "boolean") return null;
  if (p.fork !== undefined && typeof p.fork !== "boolean") return null;
  if (p.fork === true && p.removeSource === true) return null; // a fork keeps its source
  const { thread: _t, ...dest } = to;
  return { from: { dev, thread }, to: dest, note, removeSource: p.removeSource === true, fork: p.fork === true };
}

/** The next time a repeating event runs after `now` (or null for a one-off that already ran). */
export function nextAfter(at: number, every: number | undefined, now: number): number | null {
  if (!every) return at > now ? at : null;
  if (at > now) return at;
  const step = every * 60_000;
  return at + Math.ceil((now - at + 1) / step) * step;
}

/** Wait before delivery attempt `n` (1-based) after a real failure. */
export const RETRY_BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 60 * 60_000];
export const retryDelay = (attempt: number) => RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)]!;
