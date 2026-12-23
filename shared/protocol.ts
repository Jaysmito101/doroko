// Wire protocol shared by server and daemon. All inbound messages are validated.
import { parseNotice, type DeviceNotice, type InboxItem } from "./bridge.ts";
import { isPqAnswer, isPqEnvelope, isPqOffer, type PqAnswer, type PqEnvelope, type PqOffer } from "./pqc.ts";
import { isDeviceAuth, type DeviceAuth } from "./dashauth.ts";
import { isClientProof, type ClientProof } from "./account.ts";
import { validateSignedReleaseShape, type SignedRelease } from "./release.ts";
import { cleanApproval, isUpdateApproval, type UpdateApproval } from "./updateapproval.ts";
export const HEARTBEAT_MS = 15_000;
export const MAX_WS_BYTES = 4 * 1024 * 1024; // transport cap (rpc results); everything else is capped lower in parseDeviceMsg
export const MAX_CTRL_BYTES = 64 * 1024;

export type DeviceHello = {
  t: "hello";
  version: string;
  protocol: number;
  hostname: string;
  os: string;
  arch: string;
  exeSha256?: string;
  signed?: SignedRelease;
  /** This device's public identity key (Ed25519, hex): other devices use it to authenticate the end-to-end encrypted channel to it. */
  idpk?: string;
};
export type DeviceBeat = { t: "beat" };
export const MAX_LOG_MSG = 500;
export const MAX_LOG_BATCH = 20;
export type LogEntry = { seq: number; ts: number; level: "info" | "warn" | "error"; msg: string };
export type DeviceLogs = { t: "logs"; entries: LogEntry[] };
export type DeviceRpcRes = { t: "rpc_res"; id: string; ok: boolean; result?: unknown; error?: string };
export type TerminalDeviceMsg =
  | { t: "terminal"; session: string; event: "ready"; shell: string; e2e: PqAnswer; auth?: DeviceAuth }
  | { t: "terminal"; session: string; event: "data"; data: string }
  | { t: "terminal"; session: string; event: "e2e"; sid: string; seq: number; iv: string; ct: string }
  | { t: "terminal"; session: string; event: "exit"; code: number }
  | { t: "terminal"; session: string; event: "error"; message: string };
export type DesktopDeviceMsg =
  | { t: "desktop"; session: string; event: "answer"; sdp: string; control: boolean }
  | { t: "desktop"; session: string; event: "error"; message: string };
/** "Something changed in this workspace" (no content, only a hint to reload). Only sent for workspaces the server asked to watch. */
export type DeviceEvent = { t: "event"; ws: string; ev: "fs" | "git" | "chat" | "continuous" | "notes" };
/** Protocol 17+: something for the person's inbox (an agent asked a question, sent a notification, a schedule failed). Only sent to servers on 17+. */
/** Protocol 19+: a request the device makes of the server (an agent using the account calendar); answered with `res`. Allowlisted on the server. */
export type DeviceReq = { t: "req"; id: string; method: string; params: unknown };
/** Protocol 19+: a queued job the server delivered has finished on the device. */
export type DeviceJob = { t: "job"; job: string; state: "done" | "error" | "stopped"; thread: string };
/**
 * One frame of an end-to-end encrypted stream between two of the account's devices (daemon/peer.ts, daemon/tunnel.ts): the sealed envelope only.
 * The server checks that both devices belong to the same account and forwards it unread. Device -> server names the target; server -> device
 * names the sender (set by the server, and checked again by the receiver against the channel it belongs to).
 */
export type DeviceFrame = { t: "pf"; to: string; env: PqEnvelope };
export const MAX_FRAME_CT_CHARS = 56_000; // base64 of the sealed payload: with the rest of the message it stays under the 64 KB a device may send in one go
export type DeviceMsg = DeviceHello | DeviceBeat | DeviceLogs | DeviceRpcRes | DeviceEvent | TerminalDeviceMsg | DesktopDeviceMsg | DeviceNotice | DeviceReq | DeviceJob | DeviceFrame;
export const MAX_WATCH = 20;
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// server -> device
export type ServerMsg =
  // welcome also tells the daemon what the server is: its protocol, its software version and the newest daemon it serves.
  // (Servers older than protocol 2 send only lastSeq: treat missing fields as protocol 1 / unknown version.)
  | { t: "welcome"; lastSeq: number; protocol: number; version: string; latest: string }
  // the server refuses this daemon because it is too old or unsigned; `latest` is what to update to, `approval` the owner's signed yes to it
  | { t: "incompatible"; minProtocol: number; latest: string; reason?: string; approval?: UpdateApproval }
  | { t: "ack"; seq: number }
  // the workspaces a dashboard is looking at right now; the daemon watches exactly these (and nothing else) and reports changes
  | { t: "watch"; ws: string[] }
  | { t: "rpc"; id: string; method: string; params: unknown }
  // the answer to a device's `req`
  | { t: "res"; id: string; ok: boolean; result?: unknown; error?: string }
  | TerminalServerMsg
  | DesktopServerMsg
  // an encrypted stream frame from another of this account's devices (see DeviceFrame)
  | { t: "pf"; from: string; env: PqEnvelope };

export type TerminalInputChunk = { encoding: "utf8" | "binary"; data: string };
export type TerminalServerMsg =
  | { t: "terminal"; session: string; action: "open"; shell: string; cols: number; rows: number; e2e: PqOffer; client?: ClientProof }
  | { t: "terminal"; session: string; action: "input"; data: string }
  | { t: "terminal"; session: string; action: "input-batch"; chunks: TerminalInputChunk[] }
  | { t: "terminal"; session: string; action: "resize"; cols: number; rows: number }
  | { t: "terminal"; session: string; action: "e2e"; sid: string; seq: number; iv: string; ct: string }
  | { t: "terminal"; session: string; action: "close" };
export type DesktopServerMsg =
  | { t: "desktop"; session: string; action: "open"; monitor: string; sdp: string; client?: ClientProof }
  | { t: "desktop"; session: string; action: "close" };

export const MAX_DESKTOP_SDP_BYTES = 48 * 1024;
export const validDesktopSession = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{16,32}$/.test(v);
/** Remote desktop is one encrypted H.264 video track plus, optionally, one SCTP data channel for input; reject audio and malformed SDP. */
export function validDesktopSdp(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 16 || v.length > MAX_DESKTOP_SDP_BYTES
    || new TextEncoder().encode(v).byteLength > MAX_DESKTOP_SDP_BYTES
    || !/^v=0\r?\n/.test(v) || !/^a=fingerprint:sha-256\s/m.test(v)
    || !/^a=ice-ufrag:/m.test(v) || !/^a=ice-pwd:/m.test(v) || !/^a=setup:/m.test(v)
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)) return false;
  const media = [...v.matchAll(/^m=([^\s]+)/gm)].map((match) => match[1]?.toLowerCase());
  if (media[0] !== "video" || media.length > 2 || (media.length === 2 && media[1] !== "application")) return false;
  if (media.length === 2 && !/^m=application[ \t]+\d+[ \t]+UDP\/DTLS\/SCTP[ \t]+webrtc-datachannel\r?$/im.test(v)) return false;
  const formats = /^m=video[ \t]+[1-9]\d*[ \t]+UDP\/TLS\/RTP\/SAVPF[ \t]+([0-9 \t]+)\r?$/im.exec(v)?.[1];
  if (!formats) return false;
  const payloads = new Set(formats.trim().split(/[ \t]+/));
  return [...v.matchAll(/^a=rtpmap:(\d+)[ \t]+H264\/90000[ \t]*\r?$/gim)].some(([, payload]) =>
    !!payload && payloads.has(payload)
      && new RegExp(`^a=fmtp:${payload}[ \\t]+[^\\r\\n]*packetization-mode=1(?:[; \\t]|$)`, "im").test(v));
}

/** P2P workspace file transfer uses one SCTP data channel over WebRTC; refuse audio, video, or malformed SDP. */
export function validDataChannelSdp(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 16 || v.length > MAX_DESKTOP_SDP_BYTES
    || new TextEncoder().encode(v).byteLength > MAX_DESKTOP_SDP_BYTES
    || !/^v=0\r?\n/.test(v) || !/^a=fingerprint:sha-256\s/m.test(v)
    || !/^a=ice-ufrag:/m.test(v) || !/^a=ice-pwd:/m.test(v) || !/^a=setup:/m.test(v)
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)) return false;
  const media = [...v.matchAll(/^m=([^\s]+)/gm)].map((match) => match[1]?.toLowerCase());
  if (media.length !== 1 || media[0] !== "application") return false;
  return /^m=application[ \t]+\d+[ \t]+UDP\/DTLS\/SCTP[ \t]+webrtc-datachannel\r?$/im.test(v);
}
export function validTerminalInputBatch(chunks: unknown): chunks is TerminalInputChunk[] {
  if (!Array.isArray(chunks) || chunks.length < 1 || chunks.length > 128) return false;
  let size = 0;
  for (const chunk of chunks) {
    if (!chunk || (chunk.encoding !== "utf8" && chunk.encoding !== "binary")
      || typeof chunk.data !== "string" || chunk.data.length < 1 || chunk.data.length > 4096) return false;
    if (chunk.encoding === "binary" && (chunk.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(chunk.data))) return false;
    size += new TextEncoder().encode(JSON.stringify(chunk)).byteLength + 2;
    if (size > 14_000) return false;
  }
  return true;
}
export function parseServerMsg(raw: unknown): ServerMsg | null {
  if (typeof raw !== "string" || raw.length > 256 * 1024) return null; // a queued task can carry a shared transcript (CAL_LIMITS.context), and JSON escaping grows it
  try {
    const m = JSON.parse(raw);
    if (m?.t === "terminal" && typeof m.session === "string" && /^[A-Za-z0-9_-]{16,32}$/.test(m.session)) {
      const session: string = m.session;
      if (m.action === "open" && typeof m.shell === "string" && /^[a-z0-9_-]{1,24}$/.test(m.shell)
        && Number.isInteger(m.cols) && Number.isInteger(m.rows)
        && isPqOffer(m.e2e))
        return { t: "terminal", session, action: "open", shell: m.shell, cols: termCols(m.cols), rows: termRows(m.rows), e2e: m.e2e, ...(isClientProof(m.client) ? { client: m.client } : {}) };
      if (m.action === "input" && typeof m.data === "string" && m.data.length > 0 && m.data.length <= 4096)
        return { t: "terminal", session, action: "input", data: m.data };
      if (m.action === "input-batch" && validTerminalInputBatch(m.chunks))
        return { t: "terminal", session, action: "input-batch", chunks: m.chunks };
      if (m.action === "resize" && Number.isInteger(m.cols) && Number.isInteger(m.rows))
        return { t: "terminal", session, action: "resize", cols: termCols(m.cols), rows: termRows(m.rows) };
      if (m.action === "e2e" && isPqEnvelope(m, MAX_DASH_REQUEST_BYTES))
        return { t: "terminal", session, action: "e2e", sid: m.sid, seq: m.seq, iv: m.iv, ct: m.ct };
      if (m.action === "close") return { t: "terminal", session, action: "close" };
    }
    if (m?.t === "desktop" && validDesktopSession(m.session)) {
      if (m.action === "open" && typeof m.monitor === "string" && m.monitor.length > 0 && m.monitor.length <= 128
        && validDesktopSdp(m.sdp))
        return { t: "desktop", session: m.session, action: "open", monitor: m.monitor, sdp: m.sdp, ...(isClientProof(m.client) ? { client: m.client } : {}) };
      if (m.action === "close") return { t: "desktop", session: m.session, action: "close" };
    }
    if (m?.t === "rpc" && typeof m.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(m.id) && typeof m.method === "string" && m.method.length < 64)
      return { t: "rpc", id: m.id, method: m.method, params: m.params };
    if ((m?.t === "welcome" && Number.isSafeInteger(m.lastSeq) && m.lastSeq >= 0)) {
      const ver = (v: unknown) => (typeof v === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(v) ? v : "");
      return { t: "welcome", lastSeq: m.lastSeq, protocol: Number.isSafeInteger(m.protocol) && m.protocol > 0 ? m.protocol : 1, version: ver(m.version), latest: ver(m.latest) };
    }
    if (m?.t === "incompatible" && Number.isSafeInteger(m.minProtocol) && m.minProtocol > 0)
      return {
        t: "incompatible",
        minProtocol: m.minProtocol,
        latest: typeof m.latest === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(m.latest) ? m.latest : "",
        ...(typeof m.reason === "string" ? { reason: m.reason.slice(0, 200) } : {}),
        ...(isUpdateApproval(m.approval) ? { approval: cleanApproval(m.approval) } : {}),
      };
    if (m?.t === "ack" && Number.isSafeInteger(m.seq) && m.seq >= 0) return { t: "ack", seq: m.seq };
    if (m?.t === "res" && typeof m.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(m.id) && typeof m.ok === "boolean")
      return { t: "res", id: m.id, ok: m.ok, result: m.result, ...(typeof m.error === "string" ? { error: m.error.slice(0, 500) } : {}) };
    if (m?.t === "pf" && typeof m.from === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(m.from) && isPqEnvelope(m.env, MAX_FRAME_CT_CHARS)) return { t: "pf", from: m.from, env: m.env };
    if (m?.t === "watch" && Array.isArray(m.ws) && m.ws.length <= MAX_WATCH && m.ws.every((x: unknown) => typeof x === "string" && ID_RE.test(x))) return { t: "watch", ws: m.ws };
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
  if (m.t === "notice") return parseNotice(m);
  if (m.t === "pf" && typeof m.to === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(m.to) && isPqEnvelope(m.env, MAX_FRAME_CT_CHARS)) return { t: "pf", to: m.to, env: m.env };
  if (m.t === "req" && typeof m.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(m.id) && typeof m.method === "string" && /^[a-z][a-z0-9.]{0,40}$/.test(m.method))
    return { t: "req", id: m.id, method: m.method, params: m.params };
  if (m.t === "job" && typeof m.job === "string" && /^[0-9a-f]{16}$/.test(m.job) && typeof m.thread === "string" && /^[0-9a-f]{16}$/.test(m.thread) && (m.state === "done" || m.state === "error" || m.state === "stopped"))
    return { t: "job", job: m.job, state: m.state, thread: m.thread };
  if (m.t === "event" && typeof m.ws === "string" && ID_RE.test(m.ws) && (m.ev === "fs" || m.ev === "git" || m.ev === "chat" || m.ev === "continuous" || m.ev === "notes")) return { t: "event", ws: m.ws, ev: m.ev };
  if (m.t === "rpc_res" && typeof m.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(m.id) && typeof m.ok === "boolean")
    return { t: "rpc_res", id: m.id, ok: m.ok, result: m.result, error: typeof m.error === "string" ? m.error.slice(0, 500) : undefined };
  if (m.t === "terminal" && typeof m.session === "string" && /^[A-Za-z0-9_-]{16,32}$/.test(m.session)) {
    const session: string = m.session;
    if (m.event === "ready" && typeof m.shell === "string" && /^[a-z0-9_-]{1,24}$/.test(m.shell) && isPqAnswer(m.e2e))
      return { t: "terminal", session, event: "ready", shell: m.shell, e2e: m.e2e, ...(isDeviceAuth(m.auth) ? { auth: m.auth } : {}) };
    if (m.event === "data" && typeof m.data === "string" && m.data.length > 0 && m.data.length <= 32_000 && /^[A-Za-z0-9+/]*={0,2}$/.test(m.data))
      return { t: "terminal", session, event: "data", data: m.data };
    if (m.event === "e2e" && isPqEnvelope(m, MAX_CTRL_BYTES))
      return { t: "terminal", session, event: "e2e", sid: m.sid, seq: m.seq, iv: m.iv, ct: m.ct };
    if (m.event === "exit" && Number.isSafeInteger(m.code)) return { t: "terminal", session, event: "exit", code: m.code };
    if (m.event === "error" && typeof m.message === "string") return { t: "terminal", session, event: "error", message: m.message.slice(0, 500) };
  }
  if (m.t === "desktop" && validDesktopSession(m.session)) {
    if (m.event === "answer" && validDesktopSdp(m.sdp)) return { t: "desktop", session: m.session, event: "answer", sdp: m.sdp, control: m.control === true };
    if (m.event === "error" && typeof m.message === "string") return { t: "desktop", session: m.session, event: "error", message: m.message.slice(0, 500) };
  }
  if (m.t === "logs" && Array.isArray(m.entries) && m.entries.length > 0 && m.entries.length <= MAX_LOG_BATCH) {
    const entries: LogEntry[] = [];
    for (const e of m.entries) {
      if (!e || !Number.isSafeInteger(e.seq) || e.seq < 1 || e.seq > 1e12 || !Number.isFinite(e.ts)
        || !["info", "warn", "error"].includes(e.level) || typeof e.msg !== "string") return null;
      entries.push({ seq: e.seq, ts: e.ts, level: e.level, msg: e.msg.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, MAX_LOG_MSG) });
    }
    return { t: "logs", entries };
  }
  if (m.t === "hello" && short(m.version, 32) && short(m.hostname, 128) && short(m.os, 32) && short(m.arch, 32)) {
    const exeSha256 = typeof m.exeSha256 === "string" && /^[0-9a-f]{64}$/i.test(m.exeSha256) ? m.exeSha256.toLowerCase() : undefined;
    const signed = m.signed !== undefined && validateSignedReleaseShape(m.signed) ? m.signed : undefined;
    const idpk = typeof m.idpk === "string" && /^[0-9a-f]{64}$/.test(m.idpk) ? m.idpk : undefined;
    // `protocol` is absent from daemons older than protocol 2: they speak protocol 1
    return {
      t: "hello",
      version: m.version,
      protocol: Number.isSafeInteger(m.protocol) && m.protocol > 0 && m.protocol < 1000 ? m.protocol : 1,
      hostname: m.hostname,
      os: m.os,
      arch: m.arch,
      ...(exeSha256 ? { exeSha256 } : {}),
      ...(signed ? { signed } : {}),
      ...(idpk ? { idpk } : {}),
    };
  }
  return null;
}

export const validName = (v: unknown): v is string => short(v, 64);
export const validOs = (v: unknown): v is string => short(v, 32);

// dashboard <-> server (browser websocket).
export type DashSub = { dev: string; ws: string };
export type DashSubMsg = { t: "sub"; items: DashSub[] };
export type DashRpcMsg = { t: "rpc"; id: string; dev: string; method: string; params: unknown };
export type DashApiMsg = { t: "api"; id: string; path: string; method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body: unknown };
export type DashTerminalMsg =
  | { t: "terminal"; dev: string; session: string; action: "open"; shell: string; cols: number; rows: number; e2e: PqOffer; client?: ClientProof }
  | { t: "terminal"; dev: string; session: string; action: "input"; data: string }
  | { t: "terminal"; dev: string; session: string; action: "input-batch"; chunks: TerminalInputChunk[] }
  | { t: "terminal"; dev: string; session: string; action: "resize"; cols: number; rows: number }
  | { t: "terminal"; dev: string; session: string; action: "e2e"; sid: string; seq: number; iv: string; ct: string }
  | { t: "terminal"; dev: string; session: string; action: "close" };
export type DashDesktopMsg =
  | { t: "desktop"; dev: string; session: string; action: "open"; monitor: string; sdp: string; client?: ClientProof }
  | { t: "desktop"; dev: string; session: string; action: "close" };
export type DashE2eOpenMsg = { t: "e2e_open"; root: string; pk: string; sig: string } & PqOffer;
export type DashE2eMsg = { t: "e2e" } & PqEnvelope;
export type BrowserRoute = { dev: string; kind: "direct" | "relay" | "connecting" };
export type DashMsg = { t: "network"; name: string; routes: BrowserRoute[] } | DashSubMsg | DashRpcMsg | DashApiMsg | DashTerminalMsg | DashDesktopMsg | DashE2eOpenMsg | DashE2eMsg;
export type DashEvent =
  | { t: "online"; dev: string; online: boolean }
  | { t: "changed"; dev: string; ws: string; ev: "fs" | "git" | "chat" | "continuous" | "notes" }
  | TerminalDeviceMsg
  | DesktopDeviceMsg
  | { t: "e2e_open" } & PqAnswer
  | { t: "e2e" } & PqEnvelope
  | { t: "rpc_res"; id: string; ok: true; result: unknown }
  | { t: "rpc_res"; id: string; ok: false; error: string }
  | { t: "api_res"; id: string; status: number; data: unknown }
  | { t: "notice"; item: InboxItem }
  // inbox items were marked read (on any of this user's dashboards): "all", or these ids
  | { t: "inbox_read"; ids: number[] | "all" }
  // the account calendar or a queue changed: reload it
  | { t: "cal" };

const DASH_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const MAX_DASH_REQUEST_BYTES = 256 * 1024;
/** A browser's terminal can be tiny (a phone with the keyboard up) or huge: fit it to what a shell supports instead of rejecting
 * the message, which would close the whole dashboard connection. */
export const termCols = (n: number) => Math.min(300, Math.max(20, n));
export const termRows = (n: number) => Math.min(100, Math.max(5, n));
export const MAX_DASH_EVENT_BYTES = 16 * 1024 * 1024;

export function parseDashMsg(raw: unknown): DashMsg | null {
  if (typeof raw !== "string" || raw.length > MAX_DASH_REQUEST_BYTES
    || new TextEncoder().encode(raw).byteLength > MAX_DASH_REQUEST_BYTES) return null;
  try {
    const m = JSON.parse(raw);
    if (m?.t === "terminal" && typeof m.dev === "string" && ID_RE.test(m.dev)
      && typeof m.session === "string" && /^[A-Za-z0-9_-]{16,32}$/.test(m.session)) {
      const dev: string = m.dev, session: string = m.session;
      if (m.action === "open" && typeof m.shell === "string" && /^[a-z0-9_-]{1,24}$/.test(m.shell)
        && Number.isInteger(m.cols) && Number.isInteger(m.rows)
        && isPqOffer(m.e2e))
        return { t: "terminal", dev, session, action: "open", shell: m.shell, cols: termCols(m.cols), rows: termRows(m.rows), e2e: m.e2e, ...(isClientProof(m.client) ? { client: m.client } : {}) };
      if (m.action === "input" && typeof m.data === "string" && m.data.length > 0 && m.data.length <= 4096)
        return { t: "terminal", dev, session, action: "input", data: m.data };
      if (m.action === "input-batch" && validTerminalInputBatch(m.chunks))
        return { t: "terminal", dev, session, action: "input-batch", chunks: m.chunks };
      if (m.action === "resize" && Number.isInteger(m.cols) && Number.isInteger(m.rows))
        return { t: "terminal", dev, session, action: "resize", cols: termCols(m.cols), rows: termRows(m.rows) };
      if (m.action === "e2e" && isPqEnvelope(m, MAX_DASH_REQUEST_BYTES))
        return { t: "terminal", dev, session, action: "e2e", sid: m.sid, seq: m.seq, iv: m.iv, ct: m.ct };
      if (m.action === "close") return { t: "terminal", dev, session, action: "close" };
    }
    if (m?.t === "desktop" && typeof m.dev === "string" && ID_RE.test(m.dev) && validDesktopSession(m.session)) {
      if (m.action === "open" && typeof m.monitor === "string" && m.monitor.length > 0 && m.monitor.length <= 128
        && validDesktopSdp(m.sdp))
        return { t: "desktop", dev: m.dev, session: m.session, action: "open", monitor: m.monitor, sdp: m.sdp, ...(isClientProof(m.client) ? { client: m.client } : {}) };
      if (m.action === "close") return { t: "desktop", dev: m.dev, session: m.session, action: "close" };
    }
    if (m?.t === "network" && typeof m.name === "string" && m.name.length <= 64 &&
      Array.isArray(m.routes) && m.routes.length <= 128 &&
      m.routes.every((r: BrowserRoute) => typeof r?.dev === "string" && ID_RE.test(r.dev) &&
        ["direct", "relay", "connecting"].includes(r.kind))) {
      return { t: "network", name: m.name.trim(), routes: m.routes.map(({ dev, kind }: BrowserRoute) => ({ dev, kind })) };
    }
    if (m?.t === "sub" && Array.isArray(m.items) && m.items.length <= MAX_WATCH) {
      const items: DashSub[] = [];
      for (const i of m.items) {
        if (!i || typeof i.dev !== "string" || typeof i.ws !== "string" || !ID_RE.test(i.dev) || !ID_RE.test(i.ws)) return null;
        items.push({ dev: i.dev, ws: i.ws });
      }
      return { t: "sub", items };
    }
    if (m?.t === "rpc" && typeof m.id === "string" && DASH_ID_RE.test(m.id)
      && typeof m.dev === "string" && ID_RE.test(m.dev)
      && typeof m.method === "string" && m.method.length > 0 && m.method.length < 64)
      return { t: "rpc", id: m.id, dev: m.dev, method: m.method, params: m.params };
    if (m?.t === "api" && typeof m.id === "string" && DASH_ID_RE.test(m.id)
      && typeof m.path === "string" && m.path.startsWith("/api/") && m.path.length <= MAX_DASH_REQUEST_BYTES && !/[\x00-\x1f\x7f#]/.test(m.path)
      && (m.method === "GET" || m.method === "POST" || m.method === "PUT" || m.method === "PATCH" || m.method === "DELETE"))
      return { t: "api", id: m.id, path: m.path, method: m.method, body: m.body };
    if (m?.t === "e2e_open" && typeof m.root === "string" && typeof m.pk === "string" && typeof m.sig === "string"
        && /^[a-f0-9]{64}$/.test(m.root) && /^[a-f0-9]{64}$/.test(m.pk) && /^[a-f0-9]{128}$/.test(m.sig)
        && isPqOffer(m as unknown)) return { t: "e2e_open", root: m.root, pk: m.pk, sig: m.sig, mlkemPk: m.mlkemPk, x25519Pk: m.x25519Pk, nonce: m.nonce };
    if (m?.t === "e2e" && isPqEnvelope(m, MAX_DASH_REQUEST_BYTES)) return { t: "e2e", sid: m.sid, seq: m.seq, iv: m.iv, ct: m.ct };
  } catch { return null; }
  return null;
}

export function parseDashEvent(raw: unknown): DashEvent | null {
  if (typeof raw !== "string" || raw.length > MAX_DASH_EVENT_BYTES
    || new TextEncoder().encode(raw).byteLength > MAX_DASH_EVENT_BYTES) return null;
  try {
    const m = JSON.parse(raw);
    if (m?.t === "e2e_open" && isPqAnswer(m)) return { t: "e2e_open", sid: m.sid, mlkemCt: m.mlkemCt, x25519Pk: m.x25519Pk, nonce: m.nonce };
    if (m?.t === "e2e" && isPqEnvelope(m, MAX_DASH_EVENT_BYTES)) return { t: "e2e", sid: m.sid, seq: m.seq, iv: m.iv, ct: m.ct };
    if (m?.t === "cal") return { t: "cal" };
    if (m?.t === "online" && typeof m.dev === "string" && ID_RE.test(m.dev) && typeof m.online === "boolean")
      return { t: "online", dev: m.dev, online: m.online };
    if (m?.t === "changed" && typeof m.dev === "string" && ID_RE.test(m.dev)
      && typeof m.ws === "string" && ID_RE.test(m.ws) && (m.ev === "fs" || m.ev === "git" || m.ev === "chat" || m.ev === "continuous" || m.ev === "notes"))
      return { t: "changed", dev: m.dev, ws: m.ws, ev: m.ev };
    if (m?.t === "terminal" && typeof m.session === "string" && /^[A-Za-z0-9_-]{16,32}$/.test(m.session)) {
      const session: string = m.session;
      if (m.event === "ready" && typeof m.shell === "string" && /^[a-z0-9_-]{1,24}$/.test(m.shell) && isPqAnswer(m.e2e))
        return { t: "terminal", session, event: "ready", shell: m.shell, e2e: m.e2e, ...(isDeviceAuth(m.auth) ? { auth: m.auth } : {}) };
      if (m.event === "data" && typeof m.data === "string" && m.data.length > 0 && m.data.length <= 32_000 && /^[A-Za-z0-9+/]*={0,2}$/.test(m.data))
        return { t: "terminal", session, event: "data", data: m.data };
      if (m.event === "e2e" && isPqEnvelope(m, MAX_CTRL_BYTES))
        return { t: "terminal", session, event: "e2e", sid: m.sid, seq: m.seq, iv: m.iv, ct: m.ct };
      if (m.event === "exit" && Number.isSafeInteger(m.code)) return { t: "terminal", session, event: "exit", code: m.code };
      if (m.event === "error" && typeof m.message === "string") return { t: "terminal", session, event: "error", message: m.message.slice(0, 500) };
    }
    if (m?.t === "desktop" && validDesktopSession(m.session)) {
      if (m.event === "answer" && validDesktopSdp(m.sdp)) return { t: "desktop", session: m.session, event: "answer", sdp: m.sdp, control: m.control === true };
      if (m.event === "error" && typeof m.message === "string") return { t: "desktop", session: m.session, event: "error", message: m.message.slice(0, 500) };
    }
    if (m?.t === "rpc_res" && typeof m.id === "string" && DASH_ID_RE.test(m.id) && typeof m.ok === "boolean") {
      if (m.ok) return { t: "rpc_res", id: m.id, ok: true, result: m.result };
      return { t: "rpc_res", id: m.id, ok: false, error: typeof m.error === "string" ? m.error.slice(0, 500) : "device error" };
    }
    if (m?.t === "notice" && m.item && typeof m.item === "object" && Number.isSafeInteger(m.item.id) && typeof m.item.dev === "string" && ID_RE.test(m.item.dev)) {
      const n = parseNotice(m.item);
      if (n && typeof m.item.device === "string" && Number.isFinite(m.item.ts))
        return { t: "notice", item: { id: m.item.id, dev: m.item.dev, device: m.item.device.slice(0, 64), ws: n.ws, thread: n.thread ?? "", kind: n.kind, level: n.level, title: n.title, body: n.body, ts: m.item.ts, read: m.item.read === true, ...(n.sealed ? { sealed: true as const } : {}) } };
    }
    if (m?.t === "inbox_read" && (m.ids === "all" || (Array.isArray(m.ids) && m.ids.length <= 100 && m.ids.every((x: unknown) => Number.isSafeInteger(x)))))
      return { t: "inbox_read", ids: m.ids === "all" ? "all" : [...m.ids] };
    if (m?.t === "api_res" && typeof m.id === "string" && DASH_ID_RE.test(m.id)
      && Number.isInteger(m.status) && m.status >= 100 && m.status <= 599)
      return { t: "api_res", id: m.id, status: m.status, data: m.data };
  } catch { return null; }
  return null;
}

/**
 * Remote desktop input, sent browser → device over the session's encrypted WebRTC data channel (the server never sees it).
 * Coordinates are normalized to the shared display (0..1). Keys are KeyboardEvent.code names; the device maps only the ones it knows.
 */
export type DesktopInput =
  | { t: "move"; x: number; y: number }
  | { t: "button"; b: 0 | 1 | 2; down: boolean }
  | { t: "wheel"; dx: number; dy: number }
  | { t: "key"; code: string; down: boolean }
  | { t: "text"; text: string }
  | { t: "release" };
export const MAX_DESKTOP_INPUT_BYTES = 1024;
const unit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const wheel = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.max(-2400, Math.min(2400, Math.round(v))) : null;
export function parseDesktopInput(raw: unknown): DesktopInput | null {
  if (typeof raw !== "string" || raw.length > MAX_DESKTOP_INPUT_BYTES) return null;
  let m: any;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== "object") return null;
  if (m.t === "move" && unit(m.x) && unit(m.y)) return { t: "move", x: m.x, y: m.y };
  if (m.t === "button" && (m.b === 0 || m.b === 1 || m.b === 2) && typeof m.down === "boolean") return { t: "button", b: m.b, down: m.down };
  if (m.t === "wheel") { const dx = wheel(m.dx), dy = wheel(m.dy); if (dx !== null && dy !== null && (dx || dy)) return { t: "wheel", dx, dy }; return null; }
  if (m.t === "key" && typeof m.code === "string" && /^[A-Za-z0-9]{1,24}$/.test(m.code) && typeof m.down === "boolean") return { t: "key", code: m.code, down: m.down };
  if (m.t === "text" && typeof m.text === "string" && m.text.length > 0 && m.text.length <= 256) {
    const text = m.text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    return text ? { t: "text", text } : null;
  }
  if (m.t === "release") return { t: "release" };
  return null;
}
