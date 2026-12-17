// The agent bridge: how a coding agent that Doroko started talks back to Doroko (ask the person something, notify them, show progress,
// schedule a follow-up, call tools the person defined, read skills). Shared by the daemon (which serves it on loopback to the agent it
// started) and the dashboard (which manages tools, skills and schedules, and renders what agents send).

export const TOOL_NAME = /^[a-z][a-z0-9_-]{0,39}$/;
export const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
export const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const WS_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CTRL = /[\x00-\x1f\x7f]/;
const CTRL_ML = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // newlines and tabs allowed

export const BRIDGE_LIMITS = {
  tools: 50,
  schedules: 30,
  description: 300,
  skill: 20_000,
  args: 32,
  arg: 1000,
  params: 12,
  headers: 10,
  headerValue: 2000,
  url: 2000,
  output: 64 * 1024,
  question: 2000,
  options: 8,
  option: 80,
  answer: 4000,
  noticeTitle: 120,
  noticeBody: 1000,
  prompt: 8000,
  asksPerTurn: 6,
  noticesPerTurn: 30,
  schedulesPerTurn: 5,
  minEveryMin: 5,
  maxEveryMin: 7 * 24 * 60,
  maxDelayMin: 30 * 24 * 60,
} as const;

export type ToolKind = "script" | "http" | "skill";
export type ToolParam = { name: string; type: "string" | "number" | "boolean"; description: string; required: boolean };

/**
 * A tool or skill the person defined. `ws` limits it to one workspace (absent: every workspace on the device).
 * script: `command` is an argv (no shell); `{{param}}` in an element is replaced by that input, and the whole input is also sent as JSON on stdin.
 * http: Doroko calls `url` (https, or http on loopback) with the input (JSON body for POST, query string for GET) and the saved headers,
 *       so a secret header (an API key) is used without being put in the conversation.
 * skill: markdown instructions an agent can read on demand.
 */
export type CustomTool = {
  id: string; name: string; description: string; kind: ToolKind; enabled: boolean; ws?: string;
  params: ToolParam[];
  command?: string[]; timeoutSec?: number;
  url?: string; method?: "GET" | "POST"; headers?: Record<string, string>;
  content?: string;
  createdAt: number; updatedAt: number;
};
/** What the dashboard sees: header values never leave the device. */
export type CustomToolView = Omit<CustomTool, "headers"> & { headerNames?: string[] };

export type Schedule = {
  id: string; ws: string; agent: string; title: string; prompt: string;
  /** Continue this conversation (a new one is started if it was deleted). */
  thread?: string;
  model?: string; effort?: string;
  /** Next time it runs (ms). */
  at: number;
  /** Repeat every N minutes; absent = once. */
  every?: number;
  enabled: boolean;
  createdBy: "agent" | "user";
  createdAt: number; runs: number; lastRun?: number; lastResult?: string;
};

/** What a device tells its owner's dashboards (also kept in the server's inbox). */
export type NoticeKind = "ask" | "notify" | "schedule";
export type NoticeLevel = "info" | "success" | "warn" | "error";
export type DeviceNotice = { t: "notice"; ws: string; thread?: string; kind: NoticeKind; level: NoticeLevel; title: string; body: string };
export type InboxItem = { id: number; dev: string; device: string; ws: string; thread: string; kind: NoticeKind; level: NoticeLevel; title: string; body: string; ts: number; read: boolean };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const line = (v: unknown, max: number, empty = false): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return (s || empty) && s.length <= max && !CTRL.test(s) ? s : null;
};
const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s && s.length <= max && !CTRL_ML.test(s) ? s : null;
};

/** https anywhere, or plain http only on this machine. No credentials or fragments in the URL. `{{param}}` placeholders are allowed. */
export function toolUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > BRIDGE_LIMITS.url || CTRL.test(v) || /\s/.test(v)) return null;
  try {
    const u = new URL(v.replace(/\{\{[A-Za-z_][A-Za-z0-9_]{0,39}\}\}/g, "x"));
    if (u.username || u.password || u.hash) return null;
    if (u.protocol === "https:") return v;
    if (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) return v;
    return null;
  } catch { return null; }
}

/**
 * Validates tools.save params. Returns the normalized tool fields (without id/timestamps), or null.
 * Header values may be omitted to keep what the device already has for that header name.
 */
export function validateToolInput(p: Record<string, unknown>): (Omit<CustomTool, "id" | "createdAt" | "updatedAt" | "headers"> & { id?: string; headers?: { name: string; value?: string }[] }) | null {
  const id = p.id === undefined ? undefined : typeof p.id === "string" && HEX16.test(p.id) ? p.id : null;
  const name = typeof p.name === "string" && TOOL_NAME.test(p.name) && !p.name.startsWith("doroko") ? p.name : null;
  const description = line(p.description ?? "", BRIDGE_LIMITS.description, true);
  const kind: ToolKind | null = p.kind === "script" || p.kind === "http" || p.kind === "skill" ? p.kind : null;
  const ws = p.ws === undefined || p.ws === "" ? undefined : typeof p.ws === "string" && WS_ID.test(p.ws) ? p.ws : null;
  if (id === null || !name || description === null || !kind || ws === null || (p.enabled !== undefined && typeof p.enabled !== "boolean")) return null;
  const params: ToolParam[] = [];
  if (p.params !== undefined) {
    if (!Array.isArray(p.params) || p.params.length > BRIDGE_LIMITS.params) return null;
    const seen = new Set<string>();
    for (const x of p.params) {
      if (!isObj(x) || typeof x.name !== "string" || !PARAM_NAME.test(x.name) || seen.has(x.name)) return null;
      if (x.type !== "string" && x.type !== "number" && x.type !== "boolean") return null;
      const d = line(x.description ?? "", 200, true);
      if (d === null || (x.required !== undefined && typeof x.required !== "boolean")) return null;
      seen.add(x.name); params.push({ name: x.name, type: x.type, description: d, required: x.required === true });
    }
  }
  const base = { ...(id ? { id } : {}), name, description, kind, enabled: p.enabled !== false, ...(ws ? { ws } : {}), params };
  if (kind === "script") {
    if (!Array.isArray(p.command) || p.command.length < 1 || p.command.length > BRIDGE_LIMITS.args) return null;
    if (!p.command.every((a) => typeof a === "string" && a.length <= BRIDGE_LIMITS.arg && !CTRL.test(a)) || !(p.command[0] as string).trim()) return null;
    const timeoutSec = p.timeoutSec === undefined ? 60 : typeof p.timeoutSec === "number" && Number.isInteger(p.timeoutSec) && p.timeoutSec >= 1 && p.timeoutSec <= 600 ? p.timeoutSec : null;
    if (timeoutSec === null) return null;
    return { ...base, command: p.command as string[], timeoutSec };
  }
  if (kind === "http") {
    const url = toolUrl(p.url);
    const method = p.method === undefined ? "POST" : p.method === "GET" || p.method === "POST" ? p.method : null;
    if (!url || !method) return null;
    const headers: { name: string; value?: string }[] = [];
    if (p.headers !== undefined) {
      if (!Array.isArray(p.headers) || p.headers.length > BRIDGE_LIMITS.headers) return null;
      const seen = new Set<string>();
      for (const h of p.headers) {
        if (!isObj(h) || typeof h.name !== "string" || !HEADER_NAME.test(h.name) || seen.has(h.name.toLowerCase())) return null;
        if (/^(host|content-length|connection|transfer-encoding|cookie)$/i.test(h.name)) return null;
        if (h.value !== undefined && (typeof h.value !== "string" || h.value.length > BRIDGE_LIMITS.headerValue || CTRL.test(h.value))) return null;
        seen.add(h.name.toLowerCase()); headers.push({ name: h.name, ...(typeof h.value === "string" ? { value: h.value } : {}) });
      }
    }
    const timeoutSec = p.timeoutSec === undefined ? 30 : typeof p.timeoutSec === "number" && Number.isInteger(p.timeoutSec) && p.timeoutSec >= 1 && p.timeoutSec <= 120 ? p.timeoutSec : null;
    if (timeoutSec === null) return null;
    return { ...base, url, method, headers, timeoutSec };
  }
  const content = text(p.content, BRIDGE_LIMITS.skill);
  return content ? { ...base, params: [], content } : null;
}

const AGENTS = ["claude-code", "codex", "opencode", "antigravity"];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/;
const EFFORT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** Validates schedule.save params (from the dashboard). */
export function validateScheduleInput(p: Record<string, unknown>): Omit<Schedule, "id" | "createdBy" | "createdAt" | "runs" | "lastRun" | "lastResult"> & { id?: string } | null {
  const id = p.id === undefined ? undefined : typeof p.id === "string" && HEX16.test(p.id) ? p.id : null;
  const ws = typeof p.ws === "string" && WS_ID.test(p.ws) ? p.ws : null;
  const agent = typeof p.agent === "string" && AGENTS.includes(p.agent) ? p.agent : null;
  const prompt = text(p.prompt, BRIDGE_LIMITS.prompt);
  const title = line(p.title ?? "", 80, true);
  const thread = p.thread === undefined ? undefined : typeof p.thread === "string" && HEX16.test(p.thread) ? p.thread : null;
  const model = p.model === undefined ? undefined : typeof p.model === "string" && MODEL.test(p.model) ? p.model : null;
  const effort = p.effort === undefined ? undefined : typeof p.effort === "string" && EFFORT.test(p.effort) ? p.effort : null;
  const at = typeof p.at === "number" && Number.isSafeInteger(p.at) && p.at > 0 ? p.at : null;
  const every = p.every === undefined ? undefined : typeof p.every === "number" && Number.isInteger(p.every) && p.every >= BRIDGE_LIMITS.minEveryMin && p.every <= BRIDGE_LIMITS.maxEveryMin ? p.every : null;
  if (id === null || !ws || !agent || !prompt || title === null || thread === null || model === null || effort === null || !at || every === null) return null;
  if (p.enabled !== undefined && typeof p.enabled !== "boolean") return null;
  return { ...(id ? { id } : {}), ws, agent, prompt, title: title || prompt.split("\n")[0]!.slice(0, 60), ...(thread ? { thread } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), at, ...(every ? { every } : {}), enabled: p.enabled !== false };
}

const clean = (s: string, max: number) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ").trim().slice(0, max);

/** A notice from a device (validated on the server: the device is not trusted to send well-formed text). */
export function parseNotice(m: Record<string, unknown>): DeviceNotice | null {
  if (typeof m.ws !== "string" || !WS_ID.test(m.ws)) return null;
  if (m.thread !== undefined && (typeof m.thread !== "string" || !HEX16.test(m.thread))) return null;
  if (m.kind !== "ask" && m.kind !== "notify" && m.kind !== "schedule") return null;
  const level = m.level === "success" || m.level === "warn" || m.level === "error" ? m.level : "info";
  if (typeof m.title !== "string" || typeof m.body !== "string") return null;
  const title = clean(m.title.replace(/\s+/g, " "), BRIDGE_LIMITS.noticeTitle), body = clean(m.body, BRIDGE_LIMITS.noticeBody);
  if (!title) return null;
  return { t: "notice", ws: m.ws, ...(m.thread ? { thread: m.thread } : {}), kind: m.kind, level, title, body };
}
