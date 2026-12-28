// The agent bridge: how a coding agent that Doroko started talks back to Doroko (ask the person something, notify them, show progress,
// schedule a follow-up, call tools the person defined, read skills). Shared by the daemon (which serves it on loopback to the agent it
// started) and the dashboard (which manages tools, skills and schedules, and renders what agents send).

export const TOOL_NAME = /^[a-z][a-z0-9_-]{0,39}$/;
export const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
export const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
/** A tool's group: agents browse tools group by group, so many tools do not crowd their context. */
export const GROUP_NAME = /^[a-z][a-z0-9_-]{0,23}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const WS_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CTRL = /[\x00-\x1f\x7f]/;
const CTRL_ML = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // newlines and tabs allowed

export const BRIDGE_LIMITS = {
  tools: 50,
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
  asksPerTurn: 6,
  noticesPerTurn: 30,
  schedulesPerTurn: 5,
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
  /** Where it is listed for agents (default "general"). */
  group?: string;
  /** Offered to agents directly (an MCP tool of its own, named in their instructions) instead of only through the group listing. */
  pinned?: boolean;
  params: ToolParam[];
  command?: string[]; timeoutSec?: number;
  url?: string; method?: "GET" | "POST"; headers?: Record<string, string>;
  content?: string;
  createdAt: number; updatedAt: number;
};
/** What the dashboard sees: header values never leave the device. */
export type CustomToolView = Omit<CustomTool, "headers"> & { headerNames?: string[] };

/** What a device tells its owner's dashboards (also kept in the server's inbox). */
export type NoticeKind = "ask" | "notify" | "schedule" | "reply";
export type NoticeLevel = "info" | "success" | "warn" | "error";
/** `sealed`: title and body are encrypted to the account's inbox key (shared/sealbox.ts) and travel as one ciphertext in `body`. */
export type DeviceNotice = { t: "notice"; ws: string; thread?: string; kind: NoticeKind; level: NoticeLevel; title: string; body: string; sealed?: true } & NoticeAbout;
/** What a notification is about (added by daemon/notices.ts; only ever travels sealed). */
export type NoticeAbout = {
  /** The side threads down to where it happened ("a.b"); `thread` is the main conversation then. */ side?: string;
  /** The message it leads to. */ turn?: string;
  /** The question that waits for an answer. */ ask?: string;
  /** From an agent's own page (a direct message): whose. */ desk?: string;
  /** The conversation's title. */ chat?: string;
  who?: { id: string; name: string; emoji: string; hue: number; v: number; agent?: string };
  /** It leads to a page instead of a conversation. */ page?: "devices";
  /** The question can be answered right in the list: with these, or in words. */ options?: string[]; allowText?: true;
  /** Its text stays off lock screens. */ private?: true;
  /** Listed without an alert (quiet hours, or a muted chat). */ silent?: true;
};
export type InboxItem = { id: number; dev: string; device: string; ws: string; thread: string; kind: NoticeKind; level: NoticeLevel; title: string; body: string; ts: number; read: boolean; sealed?: true } & NoticeAbout;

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
  const group = p.group === undefined || p.group === "" ? undefined : typeof p.group === "string" && GROUP_NAME.test(p.group) ? p.group : null;
  if (id === null || !name || description === null || !kind || ws === null || group === null || (p.enabled !== undefined && typeof p.enabled !== "boolean") || (p.pinned !== undefined && typeof p.pinned !== "boolean")) return null;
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
  const base = { ...(id ? { id } : {}), name, description, kind, enabled: p.enabled !== false, ...(ws ? { ws } : {}), ...(group ? { group } : {}), ...(p.pinned === true ? { pinned: true } : {}), params };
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

const clean = (s: string, max: number) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ").trim().slice(0, max);

/** A notice from a device (validated on the server: the device is not trusted to send well-formed text). */
export function parseNotice(m: Record<string, unknown>): DeviceNotice | null {
  if (typeof m.ws !== "string" || !WS_ID.test(m.ws)) return null;
  if (m.thread !== undefined && (typeof m.thread !== "string" || !HEX16.test(m.thread))) return null;
  if (m.kind !== "ask" && m.kind !== "notify" && m.kind !== "schedule" && m.kind !== "reply") return null;
  const level = m.level === "success" || m.level === "warn" || m.level === "error" ? m.level : "info";
  if (m.sealed === true) { // only the account's browsers can read it: the server stores it as it is
    if (typeof m.body !== "string" || m.body.length > 16_000 || !/^s1\.[A-Za-z0-9+/]+={0,2}$/.test(m.body)) return null;
    return { t: "notice", ws: m.ws, ...(m.thread ? { thread: m.thread } : {}), kind: m.kind, level, title: "", body: m.body, sealed: true };
  }
  if (typeof m.title !== "string" || typeof m.body !== "string") return null;
  const title = clean(m.title.replace(/\s+/g, " "), BRIDGE_LIMITS.noticeTitle), body = clean(m.body, BRIDGE_LIMITS.noticeBody);
  if (!title) return null;
  return { t: "notice", ws: m.ws, ...(m.thread ? { thread: m.thread } : {}), kind: m.kind, level, title, body, ...noticeAbout(m) };
}
/** The optional parts of a notice: whatever does not check out is left off, the notice itself still shows. */
function noticeAbout(m: Record<string, unknown>): NoticeAbout {
  const out: NoticeAbout = {}, id = (v: unknown) => typeof v === "string" && HEX16.test(v) ? v : undefined, w = isObj(m.who) ? m.who : undefined;
  if (typeof m.side === "string" && /^[0-9a-f]{16}(\.[0-9a-f]{16}){0,7}$/.test(m.side)) out.side = m.side;
  if (typeof m.turn === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(m.turn)) out.turn = m.turn;
  if (id(m.ask)) out.ask = id(m.ask);
  if (typeof m.desk === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(m.desk)) out.desk = m.desk;
  if (typeof m.chat === "string" && m.chat.trim()) out.chat = clean(m.chat.replace(/\s+/g, " "), 80);
  if (w && typeof w.id === "string" && typeof w.name === "string" && typeof w.emoji === "string" && typeof w.hue === "number" && typeof w.v === "number")
    out.who = { id: w.id.slice(0, 64), name: clean(w.name, 60), emoji: w.emoji.slice(0, 16), hue: Math.min(360, Math.max(0, Number(w.hue) || 0)), v: w.v, ...(typeof w.agent === "string" ? { agent: w.agent.slice(0, 40) } : {}) };
  if (m.page === "devices") out.page = "devices";
  if (Array.isArray(m.options) && m.options.length <= BRIDGE_LIMITS.options && m.options.every((o) => typeof o === "string" && o && o.length <= BRIDGE_LIMITS.option)) out.options = m.options as string[];
  for (const k of ["allowText", "private", "silent"] as const) if (m[k] === true) out[k] = true;
  return out;
}
