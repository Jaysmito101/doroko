// Wire protocol shared by server and daemon. All inbound messages are validated.
export const HEARTBEAT_MS = 15_000;
export const MAX_WS_BYTES = 4 * 1024 * 1024; // transport cap (rpc results); everything else is capped lower in parseDeviceMsg
export const MAX_CTRL_BYTES = 64 * 1024;

export type DeviceHello = { t: "hello"; version: string; hostname: string; os: string; arch: string };
export type DeviceBeat = { t: "beat" };
export const MAX_LOG_MSG = 500;
export const MAX_LOG_BATCH = 20;
export type LogEntry = { seq: number; ts: number; level: "info" | "warn" | "error"; msg: string };
export type DeviceLogs = { t: "logs"; entries: LogEntry[] };
export type DeviceRpcRes = { t: "rpc_res"; id: string; ok: boolean; result?: unknown; error?: string };
export type DeviceMsg = DeviceHello | DeviceBeat | DeviceLogs | DeviceRpcRes;
// server -> device
export type ServerMsg =
  | { t: "welcome"; lastSeq: number } | { t: "ack"; seq: number }
  | { t: "rpc"; id: string; method: string; params: unknown };
export function parseServerMsg(raw: unknown): ServerMsg | null {
  if (typeof raw !== "string" || raw.length > 16 * 1024) return null;
  try {
    const m = JSON.parse(raw);
    if (m?.t === "rpc" && typeof m.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(m.id) && typeof m.method === "string" && m.method.length < 64)
      return { t: "rpc", id: m.id, method: m.method, params: m.params };
    if ((m?.t === "welcome" && Number.isSafeInteger(m.lastSeq) && m.lastSeq >= 0)) return { t: "welcome", lastSeq: m.lastSeq };
    if (m?.t === "ack" && Number.isSafeInteger(m.seq) && m.seq >= 0) return { t: "ack", seq: m.seq };
  } catch {}
  return null;
}

const short = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);

export function parseDeviceMsg(raw: unknown): DeviceMsg | null {
  if (typeof raw !== "string" || raw.length > MAX_WS_BYTES) return null;
  if (raw.length > MAX_CTRL_BYTES && !raw.startsWith('{"t":"rpc_res"')) return null;
  let m: any;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== "object") return null;
  if (m.t === "beat") return { t: "beat" };
  if (m.t === "rpc_res" && typeof m.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(m.id) && typeof m.ok === "boolean")
    return { t: "rpc_res", id: m.id, ok: m.ok, result: m.result, error: typeof m.error === "string" ? m.error.slice(0, 500) : undefined };
  if (m.t === "logs" && Array.isArray(m.entries) && m.entries.length > 0 && m.entries.length <= MAX_LOG_BATCH) {
    const entries: LogEntry[] = [];
    for (const e of m.entries) {
      if (!e || !Number.isSafeInteger(e.seq) || e.seq < 1 || e.seq > 1e12 || !Number.isFinite(e.ts)
        || !["info", "warn", "error"].includes(e.level) || typeof e.msg !== "string") return null;
      entries.push({ seq: e.seq, ts: e.ts, level: e.level, msg: e.msg.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, MAX_LOG_MSG) });
    }
    return { t: "logs", entries };
  }
  if (m.t === "hello" && short(m.version, 32) && short(m.hostname, 128) && short(m.os, 32) && short(m.arch, 32))
    return { t: "hello", version: m.version, hostname: m.hostname, os: m.os, arch: m.arch };
  return null;
}

export const validName = (v: unknown): v is string => short(v, 64);
export const validOs = (v: unknown): v is string => short(v, 32);
