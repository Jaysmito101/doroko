import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isIP } from "node:net";
import type { ServerWebSocket } from "bun";
import { config } from "./config.ts";
import { db } from "./db.ts";
import { sha256, token, safeEqual } from "./crypto.ts";
import { hit, peek } from "./ratelimit.ts";
import { respond, json, err, readJson } from "./http.ts";
import { handleAccount } from "./account.ts";
import { handleShares, serveShare, serveTrackedOpen } from "./shares.ts";
import { handleGithub } from "./github.ts";
import { handleAdmin } from "./admin.ts";
import { addNotice, handleInbox } from "./inbox.ts";
import { WIDGET_FRAME_CSP, WIDGET_FRAME_HTML } from "./widgetframe.ts";
import { deviceOnline, deviceRequest, handleCalendar, initCalendar, jobReport } from "./calendar.ts";
import { audit } from "./audit.ts";
import { handleTurn, iceFor } from "./turn.ts";
import { handlePair } from "./pair.ts";
import { handleAccountKey } from "./accountkey.ts";
import { clearLogs, parseLogQuery, pruneLogs, queryLogs, syncedUpTo } from "./logs.ts";
import { slog } from "./slog.ts";
import {
  login, createSession, getSession, destroySession, csrfOk, sessionCookie, clearCookie, type Session,
} from "./auth.ts";
import { broadcastCal, broadcastNotice, broadcastOnline, closeDash, onDashMessage, openDash, relayChange, revalidate, sendDash, watchedFor, type DashData } from "./live.ts";
import { parseDashMsg, parseDeviceMsg, validName, validOs, MAX_WS_BYTES, HEARTBEAT_MS, type DashApiMsg, type DashDesktopMsg, type DashMsg, type DashTerminalMsg, type DesktopServerMsg, type TerminalServerMsg } from "../shared/protocol.ts";
import { acceptKeyExchange } from "../shared/pqc.ts";
import { fingerprint } from "../shared/fingerprint.ts";
import { makeFrameRelay } from "./frames.ts";
import { validateRpc, RPC_TIMEOUT_MS, RPC_DEFAULT_TIMEOUT_MS } from "../shared/rpc.ts";
import { ed25519 } from "@noble/curves/ed25519.js";
import { keyFingerprint, trustedReleaseKeys, verifyConnectingDaemon, verifySignedRelease, type ReleasePublicKey, type SignedRelease } from "../shared/release.ts";
import { DAEMON_VERSION, PROTOCOL_VERSION, freshness, protocolOk } from "../shared/version.ts";

// ---------- static assets (loaded once into memory => no path traversal surface) ----------
const assets = new Map<string, { body: Uint8Array; type: string }>();
const webDir = join(config.distDir, "web");
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  svg: "image/svg+xml", png: "image/png", ico: "image/x-icon", json: "application/json", webmanifest: "application/manifest+json", map: "application/json",
};
function loadAssets(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) loadAssets(p);
    else {
      const url = "/" + relative(webDir, p).split(sep).join("/");
      assets.set(url, { body: readFileSync(p), type: TYPES[e.name.split(".").pop() ?? ""] ?? "application/octet-stream" });
    }
  }
}
if (existsSync(webDir)) loadAssets(webDir);
else console.warn("warning: dist/web missing - run `bun run build:web`");

// ---------- helpers ----------
function clientIp(req: Request, srv: Bun.Server<WsData>): string {
  if (config.trustProxy) {
    const parse = (value: string | null): string | null => {
      if (!value) return null;
      const raw = value.trim();
      if (isIP(raw)) return raw;
      const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(raw)?.[1];
      if (bracketed && isIP(bracketed)) return bracketed;
      const ipv4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(raw)?.[1];
      return ipv4WithPort && isIP(ipv4WithPort) ? ipv4WithPort : null;
    };
    // Cloudflare keeps the visitor address in CF-Connecting-IP. Its optional
    // overwrite mode keeps the original IPv6 address in CF-Connecting-IPv6.
    for (const header of ["cf-connecting-ipv6", "true-client-ip", "cf-connecting-ip", "x-real-ip"]) {
      const ip = parse(req.headers.get(header));
      if (ip) return ip;
    }
    // Reverse proxies append their peer to X-Forwarded-For; take the last valid address.
    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) {
      const entries = forwarded.split(",");
      for (let i = entries.length - 1; i >= 0; i--) {
        const ip = parse(entries[i] ?? null);
        if (ip) return ip;
      }
    }
  }
  return srv.requestIP(req)?.address ?? "unknown";
}
// ---------- device connections ----------
type DeviceData = { kind: "device"; deviceId: string; ip: string; verified?: boolean; helloTimer?: ReturnType<typeof setTimeout> };
type WsData = DeviceData | DashData;
const conns = new Map<string, ServerWebSocket<DeviceData>>();
/** Encrypted stream frames between an account's devices (tunnels): checked and passed on, never read. */
const frameRelay = makeFrameRelay({
  ownerOf: (id) => db.query<{ owner_id: number }, [string]>("SELECT owner_id FROM devices WHERE id = ?").get(id)?.owner_id ?? null,
  target: (id) => conns.get(id),
});
type TerminalTunnel = { deviceId: string; userId: number; dash: ServerWebSocket<DashData> };
const terminalTunnels = new Map<string, TerminalTunnel>();
type DesktopTunnel = { deviceId: string; userId: number; dash: ServerWebSocket<DashData>; timer: ReturnType<typeof setTimeout> };
const desktopTunnels = new Map<string, DesktopTunnel>();

function activateDevice(ws: ServerWebSocket<DeviceData>) {
  if (ws.data.verified) return;
  ws.data.verified = true;
  if (ws.data.helloTimer) { clearTimeout(ws.data.helloTimer); ws.data.helloTimer = undefined; }
  closeTerminalsForDevice(ws.data.deviceId, "Device reconnected.");
  closeDesktopsForDevice(ws.data.deviceId, "Device reconnected.");
  conns.get(ws.data.deviceId)?.close(4000, "replaced");
  conns.set(ws.data.deviceId, ws);
  broadcastOnline(ws.data.deviceId, true);
  slog("device_connected", { device: ws.data.deviceId });
  db.query("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now(), ws.data.deviceId);
  const last = syncedUpTo(ws.data.deviceId);
  ws.send(JSON.stringify({ t: "welcome", lastSeq: last, protocol: PROTOCOL_VERSION, version: DAEMON_VERSION, latest: DAEMON_VERSION }));
}

function sendTerminalToDevice(deviceId: string, message: TerminalServerMsg) {
  const device = conns.get(deviceId);
  if (!device) return false;
  try { device.send(JSON.stringify(message)); return true; } catch { return false; }
}

function sendTerminalError(dash: ServerWebSocket<DashData>, session: string, message: string) {
  sendDash(dash, { t: "terminal", session, event: "error", message: message.slice(0, 500) });
}

function endTerminal(session: string, message?: string) {
  const tunnel = terminalTunnels.get(session);
  if (!tunnel) return;
  terminalTunnels.delete(session);
  sendTerminalToDevice(tunnel.deviceId, { t: "terminal", session, action: "close" });
  if (message) sendTerminalError(tunnel.dash, session, message);
}

function closeTerminalsForDash(dash: ServerWebSocket<DashData>) {
  for (const [session, tunnel] of terminalTunnels) if (tunnel.dash === dash) endTerminal(session);
}

function closeTerminalsForDevice(deviceId: string, message = "Device disconnected.") {
  for (const [session, tunnel] of terminalTunnels) {
    if (tunnel.deviceId !== deviceId) continue;
    terminalTunnels.delete(session);
    sendTerminalError(tunnel.dash, session, message);
  }
}

function sendDesktopToDevice(deviceId: string, message: DesktopServerMsg) {
  const device = conns.get(deviceId);
  if (!device) return false;
  try { device.send(JSON.stringify(message)); return true; } catch { return false; }
}

function sendDesktopError(dash: ServerWebSocket<DashData>, session: string, message: string) {
  sendDash(dash, { t: "desktop", session, event: "error", message: message.slice(0, 500) });
}

function endDesktop(session: string, message?: string) {
  const tunnel = desktopTunnels.get(session);
  if (!tunnel) return;
  desktopTunnels.delete(session);
  clearTimeout(tunnel.timer);
  sendDesktopToDevice(tunnel.deviceId, { t: "desktop", session, action: "close" });
  if (message) sendDesktopError(tunnel.dash, session, message);
}

function closeDesktopsForDash(dash: ServerWebSocket<DashData>) {
  for (const [session, tunnel] of desktopTunnels) if (tunnel.dash === dash) endDesktop(session);
}

function closeDesktopsForDevice(deviceId: string, message = "Device disconnected.") {
  for (const [session, tunnel] of desktopTunnels) {
    if (tunnel.deviceId !== deviceId) continue;
    desktopTunnels.delete(session);
    clearTimeout(tunnel.timer);
    sendDesktopError(tunnel.dash, session, message);
  }
}

function handleDesktop(dash: ServerWebSocket<DashData>, message: DashDesktopMsg) {
  if (message.action === "open") {
    if (desktopTunnels.has(message.session)) return sendDesktopError(dash, message.session, "That remote desktop session ID is already in use.");
    const device = db.query<{ id: string; protocol: number; name: string }, [string, number]>(
      "SELECT id, protocol, name FROM devices WHERE id = ? AND owner_id = ?").get(message.dev, dash.data.userId);
    if (!device) return sendDesktopError(dash, message.session, "That device is not available to this account.");
    if (!conns.has(message.dev)) return sendDesktopError(dash, message.session, "That device is offline.");
    if (device.protocol < PROTOCOL_VERSION) return sendDesktopError(dash, message.session, "Update this device daemon before opening remote desktop.");
    if ([...desktopTunnels.values()].some((item) => item.userId === dash.data.userId || item.deviceId === message.dev || item.dash === dash))
      return sendDesktopError(dash, message.session, "Close the active remote desktop session before opening another.");
    const timer = setTimeout(() => endDesktop(message.session, "Remote desktop stopped after 15 minutes. Start a new session to continue."), 15 * 60_000);
    desktopTunnels.set(message.session, { deviceId: message.dev, userId: dash.data.userId, dash, timer });
    if (!sendDesktopToDevice(message.dev, { t: "desktop", session: message.session, action: "open", monitor: message.monitor, sdp: message.sdp, ...(message.client ? { client: message.client } : {}) })) {
      endDesktop(message.session);
      return sendDesktopError(dash, message.session, "The device disconnected before the direct connection could start.");
    }
    audit(dash.data.userId, "remote_desktop_opened", device.name, dash.data.ip);
    return;
  }
  const tunnel = desktopTunnels.get(message.session);
  if (!tunnel || tunnel.dash !== dash || tunnel.deviceId !== message.dev) return;
  endDesktop(message.session);
  audit(dash.data.userId, "remote_desktop_closed", tunnel.deviceId, dash.data.ip);
}

function handleTerminal(dash: ServerWebSocket<DashData>, message: DashTerminalMsg) {
  if (message.action === "open") {
    if (terminalTunnels.has(message.session)) return sendTerminalError(dash, message.session, "That terminal session ID is already in use.");
    const device = db.query<{ id: string; protocol: number; name: string }, [string, number]>(
      "SELECT id, protocol, name FROM devices WHERE id = ? AND owner_id = ?").get(message.dev, dash.data.userId);
    if (!device) return sendTerminalError(dash, message.session, "That device is not available to this account.");
    if (!conns.has(message.dev)) return sendTerminalError(dash, message.session, "That device is offline.");
    if (device.protocol < PROTOCOL_VERSION) return sendTerminalError(dash, message.session, "Update this device daemon before opening a remote shell.");
    const userSessions = [...terminalTunnels.values()].filter((item) => item.userId === dash.data.userId).length;
    const dashboardSessions = [...terminalTunnels.values()].filter((item) => item.dash === dash).length;
    if (userSessions >= 3 || dashboardSessions >= 1) return sendTerminalError(dash, message.session, "Close an existing remote shell before opening another.");
    terminalTunnels.set(message.session, { deviceId: message.dev, userId: dash.data.userId, dash });
    const forwarded = sendTerminalToDevice(message.dev, {
      t: "terminal", session: message.session, action: "open", shell: message.shell, cols: message.cols, rows: message.rows,
      e2e: message.e2e, ...(message.client ? { client: message.client } : {}),
    });
    if (!forwarded) {
      terminalTunnels.delete(message.session);
      return sendTerminalError(dash, message.session, "The device disconnected before the shell could start.");
    }
    audit(dash.data.userId, "remote_shell_opened", `${device.name} · ${message.shell}`, dash.data.ip);
    return;
  }
  const tunnel = terminalTunnels.get(message.session);
  if (!tunnel || tunnel.dash !== dash || tunnel.deviceId !== message.dev) return;
  if (message.action === "close") {
    endTerminal(message.session);
    audit(dash.data.userId, "remote_shell_closed", tunnel.deviceId, dash.data.ip);
    return;
  }
  if (!conns.has(tunnel.deviceId)) return endTerminal(message.session, "Device disconnected.");
  if (message.action === "input") sendTerminalToDevice(tunnel.deviceId, { t: "terminal", session: message.session, action: "input", data: message.data });
  else if (message.action === "input-batch") sendTerminalToDevice(tunnel.deviceId, { t: "terminal", session: message.session, action: "input-batch", chunks: message.chunks });
  else if (message.action === "resize") sendTerminalToDevice(tunnel.deviceId, { t: "terminal", session: message.session, action: "resize", cols: message.cols, rows: message.rows });
  else if (message.action === "e2e") sendTerminalToDevice(tunnel.deviceId, { t: "terminal", session: message.session, action: "e2e", sid: message.sid, seq: message.seq, iv: message.iv, ct: message.ct });
}

/** Tell a device which workspaces dashboards are looking at, so it watches those and no others. Only devices that speak protocol 3+. */
function pushWatch(deviceId: string) {
  const ws = conns.get(deviceId);
  if (!ws) return;
  const row = db.query<{ protocol: number }, [string]>("SELECT protocol FROM devices WHERE id = ?").get(deviceId);
  if ((row?.protocol ?? 1) >= 3) ws.send(JSON.stringify({ t: "watch", ws: watchedFor(deviceId) }));
}

// ---------- RPC relay (dashboard -> device) ----------
type RpcResult = { ok: boolean; result?: unknown; error?: string };
type Pending = { deviceId: string; resolve: (r: RpcResult) => void; timer: ReturnType<typeof setTimeout> };
const pending = new Map<string, Pending>();
function callDevice(deviceId: string, method: string, params: unknown, timeoutMs: number): Promise<RpcResult> {
  const ws = conns.get(deviceId);
  if (!ws) return Promise.resolve({ ok: false, error: "offline" });
  return new Promise((resolve) => {
    const id = token(9);
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: "timeout" }); }, timeoutMs);
    pending.set(id, { deviceId, resolve, timer });
    ws.send(JSON.stringify({ t: "rpc", id, method, params }));
  });
}
function failPending(deviceId: string) {
  for (const [id, p] of pending) if (p.deviceId === deviceId) { clearTimeout(p.timer); pending.delete(id); p.resolve({ ok: false, error: "device disconnected" }); }
}

function refreshDashSession(dash: ServerWebSocket<DashData>): Session | null {
  const row = db.query<{ user_id: number; username: string; csrf: string; created_at: number; last_seen: number }, [string]>(
    "SELECT s.user_id, u.username, s.csrf, s.created_at, s.last_seen FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?").get(dash.data.idHash);
  const now = Date.now();
  if (!row || row.user_id !== dash.data.userId) return null;
  if (now - row.created_at > config.sessionAbsoluteMs || now - row.last_seen > config.sessionIdleMs) {
    db.query("DELETE FROM sessions WHERE id_hash = ?").run(dash.data.idHash);
    return null;
  }
  // Terminal typing sends many frames a second: refresh the idle clock at most every 15s, not one disk write per keystroke.
  if (now - row.last_seen > 15_000) db.query("UPDATE sessions SET last_seen = ? WHERE id_hash = ?").run(now, dash.data.idHash);
  return { userId: row.user_id, username: row.username, csrf: row.csrf, idHash: dash.data.idHash };
}

type DashboardRpcReply = { status: number; result?: unknown; error?: string };
async function dashboardRpc(userId: number, deviceId: string, method: unknown, raw: unknown): Promise<DashboardRpcReply> {
  if (!hit(`rpc:${userId}`, 480, 60_000)) return { status: 429, error: "slow down" };
  const dev = db.query<{ id: string }, [string, number]>("SELECT id FROM devices WHERE id = ? AND owner_id = ?").get(deviceId, userId);
  if (!dev) return { status: 404, error: "not found" };
  if (method !== "e2e.open" && method !== "e2e.rpc") return { status: 403, error: "device RPC requires E2E encryption" };
  const params = validateRpc(method, raw);
  if (!params || typeof method !== "string") return { status: 400, error: "invalid rpc" };
  const r = await callDevice(dev.id, method, params, RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS);
  if (r.ok) return { status: 200, result: r.result };
  if (r.error === "offline") return { status: 409, error: "device is offline" };
  if (r.error === "timeout") return { status: 504, error: "device did not respond in time" };
  return { status: 422, error: r.error ?? "device error" };
}

function dashboardApiAllowed(path: string, method: string): boolean {
  const pathname = new URL(path, config.origin).pathname;
  if (pathname === "/api/enroll") return method === "POST";
  if (pathname === "/api/enroll/status") return method === "GET";
  if (pathname === "/api/devices") return method === "GET";
  if (/^\/api\/devices\/[A-Za-z0-9_-]{1,64}\/logs$/.test(pathname)) return method === "GET" || method === "DELETE";
  if (/^\/api\/devices\/[A-Za-z0-9_-]{1,64}$/.test(pathname)) return method === "PATCH" || method === "DELETE";
  if (pathname === "/api/account" || pathname === "/api/account/audit") return method === "GET";
  if (pathname === "/api/account/key") return method === "GET" || method === "POST";
  if (["/api/account/key/creds", "/api/account/key/reset", "/api/account/key/revocations", "/api/account/key/inbox"].includes(pathname)) return method === "POST";
  if (pathname === "/api/ice") return method === "GET";
  if (pathname === "/api/admin/users") return method === "GET" || method === "POST";
  if (/^\/api\/admin\/users\/\d+\/password-reset$/.test(pathname)) return method === "POST";
  if (/^\/api\/admin\/users\/\d+$/.test(pathname)) return method === "DELETE";
  if (pathname === "/api/shares") return method === "GET" || method === "POST";
  if (pathname === "/api/inbox") return method === "GET" || method === "DELETE";
  if (pathname === "/api/inbox/read") return method === "POST";
  // tasks live on the devices now (daemon/schedule.ts): only the one-time move of tasks the server held before
  if (pathname === "/api/calendar/legacy") return method === "GET";
  if (pathname === "/api/calendar/legacy/clear") return method === "POST";
  if (pathname === "/api/shares/upload") return method === "POST";
  if (pathname === "/api/account/turn") return method === "GET" || method === "POST";
  if (pathname === "/api/account/turn/delete") return method === "POST";
  if (pathname === "/api/account/pair/requests") return method === "GET";
  if (["/api/account/pair/request", "/api/account/pair/status", "/api/account/pair/challenge", "/api/account/pair/proof", "/api/account/pair/answer", "/api/account/pair/cancel"].includes(pathname)) return method === "POST";
  if (pathname === "/api/shares/tracker") return method === "POST";
  if (pathname === "/api/shares/revoke") return method === "POST";
  if (/^\/api\/shares\/[0-9a-f]{16}$/.test(pathname)) return method === "GET";
  if (pathname === "/api/github/connections") return method === "GET" || method === "POST";
  if (/^\/api\/github\/connections\/\d{1,10}$/.test(pathname)) return method === "DELETE";
  if (/^\/api\/github\/workspaces\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}$/.test(pathname)) return method === "GET" || method === "PUT" || method === "DELETE";
  if (/^\/api\/github\/workspaces\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/branches$/.test(pathname)) return method === "GET";
  if (/^\/api\/github\/workspaces\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/pulls$/.test(pathname)) return method === "GET" || method === "POST";
  if (/^\/api\/github\/workspaces\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/pulls\/\d{1,10}$/.test(pathname)) return method === "GET";
  if (/^\/api\/github\/workspaces\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/pulls\/\d{1,10}\/(comments|reviews)$/.test(pathname)) return method === "POST";
  if (/^\/api\/github\/workspaces\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/(compare|pull-template)$/.test(pathname)) return method === "GET";
  if (["/api/account/password", "/api/account/sessions/revoke", "/api/account/totp/setup", "/api/account/totp/enable", "/api/account/totp/disable"].includes(pathname)) return method === "POST";
  return false;
}

type DashboardApiReply = { status: number; data: unknown };
async function dashboardApi(
  dash: ServerWebSocket<DashData>, session: Session, m: DashApiMsg,
): Promise<DashboardApiReply> {
  if (!dashboardApiAllowed(m.path, m.method)) return { status: 404, data: { error: "not found" } };
  const url = new URL(m.path, config.origin);
  const headers = new Headers({ origin: config.origin, "x-csrf-token": m.csrf });
  const hasBody = m.body !== undefined && m.method !== "GET";
  if (hasBody) headers.set("content-type", "application/json");
  const req = new Request(url, {
    method: m.method,
    headers,
    ...(hasBody ? { body: JSON.stringify(m.body) } : {}),
  });
  const response = await handleApi({ req, url, ip: dash.data.ip, session });
  if (response.status === 429 || response.status === 403 || response.status >= 500 || response.status === 401)
    slog("http", { method: `WS ${m.method}`, path: url.pathname, status: response.status, ip: dash.data.ip });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

const DUMMY_HASH = sha256("x".repeat(43));
function authDevice(req: Request): string | null {
  const m = /^Bearer ([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const row = db.query<{ secret_hash: string }, [string]>("SELECT secret_hash FROM devices WHERE id = ?").get(m[1]!);
  const ok = safeEqual(sha256(m[2]!), row?.secret_hash ?? DUMMY_HASH);
  return row && ok ? m[1]! : null;
}

// ---------- install script ----------
const PLATFORMS = {
  "windows-x64": "doroko-daemon-windows-x64.exe",
  "linux-x64": "doroko-daemon-linux-x64",
  "linux-arm64": "doroko-daemon-linux-arm64",
  "linux-x64-musl": "doroko-daemon-linux-x64-musl",
  "linux-arm64-musl": "doroko-daemon-linux-arm64-musl",
  "darwin-x64": "doroko-daemon-darwin-x64",
  "darwin-arm64": "doroko-daemon-darwin-arm64",
} as const;
type Platform = keyof typeof PLATFORMS;
// Binaries are hashed and signature-checked once at startup (restart the server after rebuilding/signing the daemon).
const hashes = new Map<Platform, string>();
const sizes = new Map<Platform, number>();
for (const [p, f] of Object.entries(PLATFORMS) as [Platform, string][]) {
  const file = join(config.distDir, "daemon", f);
  if (existsSync(file)) { const buf = readFileSync(file); hashes.set(p, new Bun.CryptoHasher("sha256").update(buf).digest("hex")); sizes.set(p, buf.length); }
}
// Trusted Ed25519 release public keys: explicit DOROKO_RELEASE_PUBKEYS overrides defaults;
// in single-server Frontrunner deploys setting only DOROKO_RELEASE_PRIVATE_KEY derives the public key here for verification/installers.
const pubKeys: ReleasePublicKey[] = (() => {
  if (!process.env.DOROKO_RELEASE_PUBKEYS && process.env.DOROKO_RELEASE_PRIVATE_KEY) {
    const clean = process.env.DOROKO_RELEASE_PRIVATE_KEY.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(clean)) {
      const sk = Uint8Array.from(clean.match(/.{2}/g)!, (h) => parseInt(h, 16));
      const pubHex = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
      return [{ id: process.env.DOROKO_RELEASE_KEY_ID?.trim() || "doroko-prod-1", pubHex }];
    }
  }
  return trustedReleaseKeys();
})();
const allowUnsigned = process.env.DOROKO_ALLOW_UNSIGNED_RELEASES === "1";
const requireSignedDaemons = !allowUnsigned && process.env.DOROKO_ALLOW_UNSIGNED_DAEMONS !== "1";
let signedRelease: SignedRelease | null = null;
const sigFile = join(config.distDir, "daemon", "manifest.sig.json");
if (hashes.size > 0 && existsSync(sigFile)) {
  try {
    const rawSig = JSON.parse(readFileSync(sigFile, "utf8")) as SignedRelease;
    const m = verifySignedRelease(rawSig, { keys: pubKeys });
    for (const [p, asset] of Object.entries(m.platforms)) {
      if (hashes.get(p as Platform) !== asset.sha256 || sizes.get(p as Platform) !== asset.size) {
        throw new Error(`signed manifest disagrees with binary ${p}`);
      }
    }
    signedRelease = rawSig;
  } catch (e) {
    console.error(`ERROR: release signature verification failed: ${e instanceof Error ? e.message : e}`);
    slog("release_signature_invalid", { error: e instanceof Error ? e.message : String(e) });
  }
}
const releaseAllowed = () => Boolean(signedRelease) || (allowUnsigned && hashes.size > 0);
if (hashes.size === 0) console.warn("warning: no daemon builds in dist/daemon - run `bun run build:daemon`");
else if (!signedRelease && !allowUnsigned) console.error("warning: daemon binaries lack a valid manifest.sig.json — /dl downloads are disabled until signed");

const pubKeyLines = pubKeys.filter((k) => !k.revoked).map((k) => `${k.id} ${k.pubHex}`).join("\n");
const primaryFp = pubKeys[0] ? await keyFingerprint(pubKeys[0].pubHex) : "";
const tpl = (n: string) => readFileSync(join(import.meta.dir, "..", "scripts", n), "utf8");
const scripts = {
  "install.ps1": () => releaseAllowed() && hashes.has("windows-x64")
    ? tpl("install.ps1")
        .replace("{{SERVER}}", config.origin)
        .replace("{{SHA256}}", hashes.get("windows-x64")!)
        .replace("{{PUBKEYS}}", pubKeys.filter((k) => !k.revoked).map((k) => `${k.id}:${k.pubHex}`).join(";"))
        .replace("{{RELEASE_FINGERPRINT}}", primaryFp)
    : null,
  "install.sh": () => releaseAllowed() && hashes.size
    ? tpl("install.sh")
        .replace("{{SERVER}}", config.origin)
        .replace("{{HASHES}}", [...hashes].map(([p, h]) => `${p} ${h}`).join("\n"))
        .replace("{{PUBKEYS}}", pubKeyLines)
        .replace("{{RELEASE_FINGERPRINT}}", primaryFp)
    : null,
} as const;

// ---------- routes ----------
type Ctx = { req: Request; url: URL; ip: string; session?: Session };
function needAuth(c: Ctx): Session | Response {
  const s = c.session ?? getSession(c.req);
  if (!s) return err(401, "unauthorized");
  if (c.req.method !== "GET" && !csrfOk(c.req, s)) return err(403, "bad csrf token");
  return s;
}

async function handleApi(c: Ctx): Promise<Response> {
  const { req, url, ip } = c;
  const path = url.pathname;
  const method = req.method;

  if (path === "/api/login" && method === "POST") {
    if (!peek(`login:ip:${ip}`, 10, 15 * 60_000)) return err(429, "too many attempts");
    const body = await readJson(req);
    const u = body?.username, p = body?.password, code = body?.code;
    if (typeof u !== "string" || typeof p !== "string" || u.length > 64 || p.length > 256 || !u || !p || (code !== undefined && typeof code !== "string"))
      return err(400, "invalid request");
    const r = await login(u, p, code);
    if (r.status === "totp") return err(401, "two-factor code required", { totp: true });
    if (r.status === "fail") {
      hit(`login:ip:${ip}`, 10, 15 * 60_000); // only failures count toward the IP budget
      slog("login_failed", { ip }); // never the attempted username: people type passwords there
      const known = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?").get(u);
      if (known) audit(known.id, "login_failed", code ? "wrong password or code" : "wrong password", ip); // visible only to that user
      return err(401, "invalid credentials");
    }
    const { sid, csrf } = createSession(r.uid, ip, req.headers.get("user-agent") ?? "");
    audit(r.uid, "login", "", ip);
    slog("login", { user: u, ip });
    return json({ username: u, csrf }, 200, { "Set-Cookie": sessionCookie(sid) });
  }

  if (path === "/api/password/setup" && method === "POST") {
    if (!hit(`password-setup:${ip}`, 10, 15 * 60_000)) return err(429, "too many attempts");
    const body = await readJson(req);
    const secret = body?.token, password = body?.password;
    if (typeof secret !== "string" || secret.length < 32 || secret.length > 100 || typeof password !== "string" || password.length < 12 || password.length > 256)
      return err(400, "password must be 12-256 characters and the setup link must be valid");
    const key = sha256(secret);
    const user = db.query<{ id: number; username: string }, [string, number]>(
      "SELECT id, username FROM users WHERE password_setup_hash = ? AND password_setup_expires > ?").get(key, Date.now());
    if (!user) return err(400, "this password setup link is invalid or expired; ask an administrator for a new one");
    const pwHash = await Bun.password.hash(password, { algorithm: "argon2id" });
    const updated = db.transaction(() => db.query(`UPDATE users SET pw_hash = ?, password_setup_hash = NULL, password_setup_expires = NULL,
      failed = 0, locked_until = 0 WHERE id = ? AND password_setup_hash = ? AND password_setup_expires > ?`)
      .run(pwHash, user.id, key, Date.now()).changes === 1)();
    if (!updated) return err(400, "this password setup link was already used or has expired");
    const { sid, csrf } = createSession(user.id, ip, req.headers.get("user-agent") ?? "");
    audit(user.id, "password_setup_completed", "", ip);
    return json({ username: user.username, csrf }, 200, { "Set-Cookie": sessionCookie(sid) });
  }

  if (path === "/api/enroll/redeem" && method === "POST") {
    if (!hit(`redeem:${ip}`, config.redeemLimit, 15 * 60_000)) return err(429, "too many attempts");
    const b = await readJson(req);
    if (typeof b?.token !== "string" || b.token.length > 100 || !validName(b.name) || !validOs(b.os) || !validOs(b.arch))
      return err(400, "invalid request");
    if (b.hw !== undefined && (typeof b.hw !== "string" || !/^[0-9a-f]{64}$/.test(b.hw))) return err(400, "invalid request");
    const hw: string = b.hw ?? "";
    const th = sha256(b.token), now = Date.now();
    // Re-running the install on a machine that is already set up renews that device instead of adding a second one:
    //   kept     the installer proved the device's current identity (same account): it keeps its id and secret
    //   renewed  no working identity, but this account has an OFFLINE device from the same machine (hw): same id, new secret
    //            (never an online one: that is another live machine, e.g. a cloned VM, and must not be knocked off)
    //   new      otherwise
    // Matching is only ever within the account that issued the token, and the token is consumed in every case.
    const current = authDevice(req);
    type Out = { userId: number; deviceId: string; secret?: string; how: "kept" | "renewed" | "new" };
    const out = db.transaction((): Out | null => {
      // Atomic single-use consume: a token can never be redeemed twice.
      const r = db.query("UPDATE enroll_tokens SET used = 1 WHERE hash = ? AND used = 0 AND expires_at > ?").run(th, now);
      if (r.changes !== 1) return null;
      const t = db.query<{ user_id: number }, [string]>("SELECT user_id FROM enroll_tokens WHERE hash = ?").get(th)!;
      const redeemed = (deviceId: string, how: Out["how"], secret?: string): Out => {
        db.query("UPDATE enroll_tokens SET device_id = ? WHERE hash = ?").run(deviceId, th);
        return { userId: t.user_id, deviceId, how, secret };
      };
      const mine = current ? db.query<{ owner_id: number }, [string]>("SELECT owner_id FROM devices WHERE id = ?").get(current) : null;
      if (current && mine?.owner_id === t.user_id) {
        // the name stays: it may have been renamed in the dashboard
        db.query("UPDATE devices SET os = ?, arch = ?, hw = CASE WHEN ? = '' THEN hw ELSE ? END WHERE id = ?").run(b.os, b.arch, hw, hw, current);
        return redeemed(current, "kept");
      }
      const secret = token(32);
      if (hw) {
        const same = db.query<{ id: string }, [number, string]>("SELECT id FROM devices WHERE owner_id = ? AND hw = ? ORDER BY last_seen DESC, created_at DESC").all(t.user_id, hw)
          .find((d) => !conns.has(d.id));
        if (same) {
          db.query("UPDATE devices SET secret_hash = ?, os = ?, arch = ? WHERE id = ?").run(sha256(secret), b.os, b.arch, same.id);
          return redeemed(same.id, "renewed", secret);
        }
      }
      const deviceId = token(12);
      db.query("INSERT INTO devices (id, owner_id, name, os, arch, secret_hash, created_at, hw) VALUES (?,?,?,?,?,?,?,?)")
        .run(deviceId, t.user_id, b.name, b.os, b.arch, sha256(secret), now, hw);
      return redeemed(deviceId, "new", secret);
    })();
    if (!out) return err(401, "invalid or expired token");
    audit(out.userId, out.how === "new" ? "device_enrolled" : "device_reenrolled", `${b.name} (${b.os}/${b.arch})${out.how === "new" ? "" : `: ${out.how} existing device`}`, ip);
    return json(out.how === "kept" ? { deviceId: out.deviceId, kept: true } : { deviceId: out.deviceId, secret: out.secret, ...(out.how === "renewed" ? { renewed: true } : {}) });
  }

  // Lets a device ask "does the server still recognise me?" (a failed WebSocket upgrade can't say why it failed).
  if (path === "/api/device/whoami" && method === "GET") {
    if (!peek(`devauth:${ip}`, 20, 15 * 60_000)) return err(429, "too many attempts");
    if (!authDevice(req)) { hit(`devauth:${ip}`, 20, 15 * 60_000); return err(401, "unknown or removed device"); }
    return json({ ok: true });
  }

  // What the server currently offers, for `doroko update` and server-triggered updates. Stable across protocol versions:
  // an old daemon must always be able to read this to find its way forward.
  if (path === "/api/device/release" && method === "GET") {
    if (!peek(`devauth:${ip}`, 20, 15 * 60_000)) return err(429, "too many attempts");
    const devId = authDevice(req);
    if (!devId) { hit(`devauth:${ip}`, 20, 15 * 60_000); return err(401, "unauthorized"); }
    if (!releaseAllowed()) return err(503, "no signed release is currently available on this server");
    const platforms: Record<string, { sha256: string; size: number }> = {};
    for (const [p, h] of hashes) platforms[p] = { sha256: h, size: sizes.get(p) ?? 0 };
    return json({ version: DAEMON_VERSION, protocol: PROTOCOL_VERSION, minDaemonProtocol: config.minDaemonProtocol, platforms, ...(signedRelease ? { signed: signedRelease } : {}) });
  }

  // A device removing itself (`doroko uninstall`). Authenticated by its own bearer secret, never by a browser cookie.
  if (path === "/api/device/self-remove" && method === "POST") {
    if (!hit(`selfrm:${ip}`, 20, 15 * 60_000)) return err(429, "too many attempts");
    const id = authDevice(req);
    if (!id) return err(401, "unauthorized");
    const own = db.query<{ owner_id: number; name: string }, [string]>("SELECT owner_id, name FROM devices WHERE id = ?").get(id);
    db.query("DELETE FROM devices WHERE id = ?").run(id);
    if (own) audit(own.owner_id, "device_uninstalled", `${own.name} removed itself (doroko uninstall)`, ip);
    conns.get(id)?.close(4001, "revoked");
    return json({ ok: true });
  }

  const s = needAuth(c);
  if (s instanceof Response) return s;

  if (path === "/api/me" && method === "GET") return json({ username: s.username, csrf: s.csrf });
  // TURN credentials for the tab's direct device channels (shared/rtcrpc.ts): a generic relay, only used when no direct path exists
  if (path === "/api/ice" && method === "GET") return json({ iceServers: iceFor(s.userId) });
  if (path.startsWith("/api/account/key")) { const r = await handleAccountKey(req, s, path, ip); if (r) return r; }
  if (path === "/api/account/turn" || path === "/api/account/turn/delete") { const r = await handleTurn(req, s, path, ip); if (r) return r; }
  if (path.startsWith("/api/account/pair/")) { const r = await handlePair(req, s, path, ip); if (r) return r; }
  if (path.startsWith("/api/admin/")) return await handleAdmin(req, s, path, ip, (_userId, deviceIds) => {
    for (const deviceId of revalidate()) pushWatch(deviceId);
    for (const deviceId of deviceIds) {
      closeTerminalsForDevice(deviceId, "Device access was revoked because its account was removed.");
      const device = conns.get(deviceId);
      if (!device) continue;
      conns.delete(deviceId);
      broadcastOnline(deviceId, false);
      failPending(deviceId);
      device.close(4001, "account removed");
    }
  }) ?? err(404, "not found");
  if (path.startsWith("/api/account")) {
    const r = await handleAccount(req, s, path, ip);
    return r ?? err(404, "not found");
  }
  if (path === "/api/shares" || path.startsWith("/api/shares/")) {
    const r = await handleShares(req, s, path, ip);
    return r ?? err(404, "not found");
  }
  if (path === "/api/calendar" || path.startsWith("/api/calendar/") || path === "/api/queue" || path.startsWith("/api/queue/") || path === "/api/handover") {
    const r = await handleCalendar(req, s, path, ip);
    return r ?? err(404, "not found");
  }
  if (path === "/api/inbox" || path.startsWith("/api/inbox/")) {
    const r = await handleInbox(req, s, path);
    return r ?? err(404, "not found");
  }
  if (path.startsWith("/api/github/")) {
    const r = await handleGithub(req, s, path, ip);
    return r ?? err(404, "not found");
  }
  if (path === "/api/logout" && method === "POST") {
    destroySession(s.idHash);
    audit(s.userId, "logout", "", ip);
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
  }
  if (path === "/api/devices" && method === "GET") {
    const rows = db.query<any, [number]>(
      "SELECT id, name, os, arch, version, protocol, created_at, last_seen, idpk FROM devices WHERE owner_id = ? ORDER BY name, created_at, id").all(s.userId);
    const since = Date.now() - 86_400_000;
    const errs = new Map(db.query<{ device_id: string; n: number }, [number, number]>(
      `SELECT l.device_id, COUNT(*) AS n FROM device_logs l JOIN devices d ON d.id = l.device_id
       WHERE d.owner_id = ? AND l.level = 'error' AND l.ts > ? GROUP BY l.device_id`).all(s.userId, since).map((r) => [r.device_id, r.n]));
    return json(rows.map(({ idpk, ...d }) => ({
      ...d, ...(idpk ? { fingerprint: fingerprint(idpk) } : {}), online: conns.has(d.id), latest: DAEMON_VERSION, errors24h: errs.get(d.id) ?? 0,
      // the device is behind the server, or (rare) ahead of it: then it is the server that needs updating
      freshness: freshness(d.version || "0.0.0", DAEMON_VERSION, d.protocol || 1, PROTOCOL_VERSION), protocolAhead: d.protocol > PROTOCOL_VERSION,
    })));
  }
  if (path === "/api/enroll" && method === "POST") {
    if (!hit(`enroll:${s.userId}`, 10, 3600_000)) return err(429, "too many tokens requested");
    const t = token(32);
    const enrollment = sha256(t);
    audit(s.userId, "enroll_token_created", "install command generated", ip);
    db.query("INSERT INTO enroll_tokens (hash, user_id, expires_at) VALUES (?,?,?)")
      .run(enrollment, s.userId, Date.now() + config.enrollTtlMs);
    const win = (await readJson(req))?.platform === "windows";
    const command = win
      ? `$env:DOROKO_TOKEN='${t}'; irm ${config.origin}/install.ps1 | iex`
      : `curl -fsSL ${config.origin}/install.sh | DOROKO_TOKEN='${t}' sh`;
    return json({ command, enrollment, expiresInSec: config.enrollTtlMs / 1000 });
  }
  if (path === "/api/enroll/status" && method === "GET") {
    const enrollment = url.searchParams.get("id") ?? "";
    if (!/^[0-9a-f]{64}$/.test(enrollment)) return err(400, "invalid enrollment");
    const row = db.query<{ expires_at: number; id: string | null; name: string | null }, [string, number]>(`
      SELECT e.expires_at, d.id, d.name FROM enroll_tokens e
      LEFT JOIN devices d ON d.id = e.device_id AND d.owner_id = e.user_id
      WHERE e.hash = ? AND e.user_id = ?`).get(enrollment, s.userId);
    if (!row || row.expires_at <= Date.now()) return err(404, "This install command expired. Generate a new one.");
    return json({ device: row.id && conns.has(row.id) ? { id: row.id, name: row.name } : null });
  }
  const lg = /^\/api\/devices\/([A-Za-z0-9_-]{1,64})\/logs$/.exec(path);
  if (lg && method === "GET") {
    const q = parseLogQuery(url.searchParams);
    if (typeof q === "string") return err(400, q);
    const page = queryLogs(lg[1]!, s.userId, q);
    return page ? json(page) : err(404, "not found");
  }
  if (lg && method === "DELETE") { // clear the server's copy of the log (the device keeps its own file)
    const b = await readJson(req);
    const days = b?.olderThanDays;
    if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= 3650)) return err(400, "invalid olderThanDays");
    const removed = clearLogs(lg[1]!, s.userId, days);
    if (removed === null) return err(404, "not found");
    audit(s.userId, "device_log_cleared", days === undefined ? `all entries (${removed})` : `entries older than ${days} day${days === 1 ? "" : "s"} (${removed})`, ip);
    return json({ removed });
  }
  const del = /^\/api\/devices\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (del && method === "PATCH") {
    const name = (await readJson(req))?.name;
    if (typeof name !== "string") return err(400, "invalid name");
    const clean = name.trim();
    if (clean.length < 1 || clean.length > 64 || /[\x00-\x1f\x7f<>]/.test(clean)) return err(400, "invalid name");
    const r = db.query("UPDATE devices SET name = ? WHERE id = ? AND owner_id = ?").run(clean, del[1]!, s.userId);
    if (r.changes) audit(s.userId, "device_renamed", clean, ip);
    return r.changes ? json({ ok: true }) : err(404, "not found");
  }
  if (del && method === "DELETE") {
    const gone = db.query<{ name: string }, [string, number]>("SELECT name FROM devices WHERE id = ? AND owner_id = ?").get(del[1]!, s.userId);
    const r = db.query("DELETE FROM devices WHERE id = ? AND owner_id = ?").run(del[1]!, s.userId);
    if (r.changes) audit(s.userId, "device_removed", `${gone?.name ?? "device"} removed from the server`, ip);
    if (r.changes) conns.get(del[1]!)?.close(4001, "revoked");
    return r.changes ? json({ ok: true }) : err(404, "not found");
  }
  return err(404, "not found");
}

// The account calendar and agent queues (server/calendar.ts) reach devices through the same validated RPC as the dashboard.
initCalendar({
  call: (dev, method, params, timeoutMs) => {
    const p = validateRpc(method, params);
    return p ? callDevice(dev, method, p, timeoutMs ?? RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS) : Promise.resolve({ ok: false, error: "invalid request" });
  },
  online: (dev) => conns.has(dev),
  changed: (userId) => broadcastCal(userId),
  notice: (dev, n) => { const r = addNotice(dev, { t: "notice", ...n }); if (r) broadcastNotice(r.userId, r.item); },
});

const server = Bun.serve<WsData>({
  hostname: config.host,
  port: config.port,
  maxRequestBodySize: 16 * 1024,
  async fetch(req, srv) {
    try {
      const url = new URL(req.url);
      if (url.host !== config.publicUrl.host && !config.trustProxy) return respond("bad host", 421);
      const ip = clientIp(req, srv);
      const c: Ctx = { req, url, ip };
      const path = url.pathname;

      if (path === "/ws/device") {
        if (!peek(`devauth:${ip}`, 20, 15 * 60_000)) { slog("ws_rate_limited", { ip }); return respond("too many attempts", 429); }
        const id = authDevice(req);
        if (!id) { hit(`devauth:${ip}`, 20, 15 * 60_000); slog("ws_auth_failed", { ip }); return respond("unauthorized", 401); }
        return srv.upgrade(req, { data: { kind: "device", deviceId: id, ip } }) ? undefined : respond("upgrade failed", 400);
      }

      if (path === "/ws/dashboard") {
        // Browsers always send Origin on websocket upgrades, and cookies alone must never be enough (cross-site websocket hijacking).
        if (req.headers.get("origin") !== config.origin) return respond("bad origin", 403);
        if (!peek(`dashws:${ip}`, 60, 60_000)) return respond("too many attempts", 429);
        hit(`dashws:${ip}`, 60, 60_000);
        const sess = getSession(req);
        if (!sess) return respond("unauthorized", 401);
        const data: DashData = { kind: "dash", userId: sess.userId, idHash: sess.idHash, ip, subs: new Set() };
        return srv.upgrade(req, { data }) ? undefined : respond("upgrade failed", 400);
      }

      if (path.startsWith("/api/")) {
        // Browser-originated state changes must come from our own origin.
        if (req.method !== "GET" && path !== "/api/enroll/redeem" && path !== "/api/device/self-remove" && req.headers.get("origin") !== config.origin)
          return err(403, "bad origin");
        const res = await handleApi(c);
        if ((res.status === 429 || res.status === 403 || res.status >= 500 || (res.status === 401 && path !== "/api/me" && path !== "/api/login")) )
          slog("http", { method: req.method, path, status: res.status, ip }); // path only: no query string, no body, no headers
        return res;
      }

      if (req.method !== "GET" && req.method !== "HEAD") return respond("method not allowed", 405);

      // the sandbox agent widgets run in (server/widgetframe.ts): its own CSP, an opaque origin, no network, framable only by the dashboard
      if (path === "/widget-frame") return respond(WIDGET_FRAME_HTML, 200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": WIDGET_FRAME_CSP, "X-Frame-Options": "SAMEORIGIN", "Cache-Control": "no-cache" });
      if (path.startsWith("/s/")) return serveShare(req, path, ip) ?? respond("not found", 404); // public links to images you shared
      if (path.startsWith("/r/")) return serveTrackedOpen(req, path, ip) ?? respond("not found", 404); // direct report opens bypass image proxies

      if (path === "/release.sig.json") {
        if (!hit(`relsig:${ip}`, 30, 60_000)) return respond("slow down", 429);
        if (!signedRelease) return respond("no signed release available", 404);
        return json(signedRelease);
      }
      if (path === "/install.ps1" || path === "/install.sh") {
        if (!hit(`install:${ip}`, 30, 60_000)) return respond("slow down", 429);
        const s = scripts[path.slice(1) as keyof typeof scripts]();
        return s ? respond(s, 200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
                 : respond("signed daemon build not available", 503);
      }
      const dl = /^\/dl\/([a-z0-9-]+)$/.exec(path);
      if (dl && Object.hasOwn(PLATFORMS, dl[1]!)) {
        if (!hit(`dl:${ip}`, 20, 60_000)) return respond("slow down", 429);
        if (!releaseAllowed()) return respond("signed daemon build not available", 503);
        const f = join(config.distDir, "daemon", PLATFORMS[dl[1]! as keyof typeof PLATFORMS]);
        if (!existsSync(f) || !statSync(f).isFile()) return respond("not found", 404);
        return respond(Bun.file(f), 200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
      }

      const a = assets.get(path === "/" ? "/index.html" : path);
      if (!a) return respond("not found", 404);
      return respond(a.body as unknown as BodyInit, 200, {
        "Content-Type": a.type,
        "Cache-Control": path === "/" || path.endsWith(".html") ? "no-store" : "public, max-age=3600",
      });
    } catch (e) {
      console.error("request error", e instanceof Error ? e.message : e);
      return respond("internal error", 500);
    }
  },
  websocket: {
    maxPayloadLength: MAX_WS_BYTES,
    idleTimeout: Math.ceil((HEARTBEAT_MS * 3) / 1000) + 5,
    sendPings: true,
    open(ws) {
      if (ws.data.kind === "dash") return openDash(ws as ServerWebSocket<DashData>);
      if (!requireSignedDaemons) activateDevice(ws as ServerWebSocket<DeviceData>);
      else ws.data.helloTimer = setTimeout(() => { try { ws.close(4002, "daemon signature verification timeout"); } catch {} }, 10_000);
    },
    message(ws, raw) {
      if (ws.data.kind === "dash") {
        const dash = ws as ServerWebSocket<DashData>;
        const session = refreshDashSession(dash);
        if (!session) {
          for (const d of closeDash(dash)) pushWatch(d);
          dash.close(4003, "session ended");
          return;
        }
        const m = parseDashMsg(raw);
        if (!m) { dash.close(1008, "protocol error"); return; }
        const dispatchDash = (msg: DashMsg) => {
          if (msg.t === "terminal") {
            if (!hit(`terminal:${dash.data.idHash}`, 2400, 10_000)) { dash.close(1008, "slow down"); return; }
            handleTerminal(dash, msg);
            return;
          }
          if (msg.t === "desktop") {
            if (!hit(`desktop:${dash.data.idHash}`, 120, 10_000)) { dash.close(1008, "slow down"); return; }
            handleDesktop(dash, msg);
            return;
          }
          if (!hit(`dash:${dash.data.idHash}`, 80, 10_000)) { dash.close(1008, "slow down"); return; }
          if (msg.t === "sub") { for (const d of onDashMessage(dash, msg)) pushWatch(d); return; }
          if (msg.t === "rpc") {
            void dashboardRpc(session.userId, msg.dev, msg.method, msg.params).then((r) => {
              if (r.status === 429 || r.status === 403 || r.status >= 500)
                slog("http", { method: "WS", path: "/ws/dashboard", status: r.status, ip: dash.data.ip });
              if (r.status === 200) sendDash(dash, { t: "rpc_res", id: msg.id, ok: true, result: r.result });
              else sendDash(dash, { t: "rpc_res", id: msg.id, ok: false, error: r.error ?? "device error" });
            }).catch((e) => {
              console.error("dashboard rpc error", e instanceof Error ? e.message : e);
              slog("http", { method: "WS", path: "/ws/dashboard", status: 500, ip: dash.data.ip });
              sendDash(dash, { t: "rpc_res", id: msg.id, ok: false, error: "internal error" });
            });
            return;
          }
          if (msg.t === "api") {
            void dashboardApi(dash, session, msg).then((r) => {
              sendDash(dash, { t: "api_res", id: msg.id, status: r.status, data: r.data });
            }).catch((e) => {
              console.error("dashboard api error", e instanceof Error ? e.message : e);
              slog("http", { method: `WS ${msg.method}`, path: new URL(msg.path, config.origin).pathname, status: 500, ip: dash.data.ip });
              sendDash(dash, { t: "api_res", id: msg.id, status: 500, data: { error: "internal error" } });
            });
          }
        };
        if (m.t === "e2e_open") {
          if (dash.data.e2e || dash.data.e2ePending) { dash.close(1008, "unexpected e2e handshake"); return; }
          dash.data.e2ePending = true;
          void acceptKeyExchange(m).then(({ answer, session: pq }) => {
            if (ws.readyState !== 1) return;
            dash.data.e2e = pq;
            dash.data.e2ePending = false;
            sendDash(dash, { t: "e2e_open", ...answer });
          }).catch(() => { dash.data.e2ePending = false; try { dash.close(1008, "e2e handshake error"); } catch {} });
          return;
        }
        if (m.t === "e2e") {
          const pq = dash.data.e2e;
          if (!pq || dash.data.e2ePending) { dash.close(1008, "e2e session not opened"); return; }
          const step = async () => {
            try {
              const innerRaw = await pq.decrypt<unknown>("c", m);
              const inner = parseDashMsg(JSON.stringify(innerRaw));
              if (!inner || inner.t === "e2e" || inner.t === "e2e_open") { dash.close(1008, "invalid e2e payload"); return; }
              const fresh = refreshDashSession(dash);
              if (!fresh) { dash.close(4003, "session ended"); return; }
              dispatchDash(inner);
            } catch {
              try { dash.close(1008, "bad e2e message"); } catch {}
            }
          };
          dash.data.rx = (dash.data.rx ?? Promise.resolve()).then(step, step);
          return;
        }
        dash.close(1008, "encrypted dashboard frame required");
        return;
      }
      const m = parseDeviceMsg(raw);
      if (!m) return ws.close(1008, "protocol error");
      if (m.t !== "hello" && !ws.data.verified) return ws.close(4002, "daemon verification required");
      if (m.t === "rpc_res") {
        const p = pending.get(m.id);
        if (!p || p.deviceId !== ws.data.deviceId) return; // a device can only answer its own requests
        clearTimeout(p.timer); pending.delete(m.id);
        p.resolve(m.ok ? { ok: true, result: m.result } : { ok: false, error: m.error ?? "error" });
        return;
      }
      if (m.t === "terminal") {
        const tunnel = terminalTunnels.get(m.session);
        if (!tunnel || tunnel.deviceId !== ws.data.deviceId) return;
        if ((m.event === "data" || m.event === "e2e") && tunnel.dash.getBufferedAmount() > 1_000_000) {
          endTerminal(m.session, "Shell output exceeded the live connection buffer limit; the session was closed.");
          return;
        }
        sendDash(tunnel.dash, m);
        if (m.event === "exit" || m.event === "error") terminalTunnels.delete(m.session);
        return;
      }
      if (m.t === "desktop") {
        if (!hit(`desktop-device:${ws.data.deviceId}`, 120, 10_000)) return;
        const tunnel = desktopTunnels.get(m.session);
        if (!tunnel || tunnel.deviceId !== ws.data.deviceId) return;
        sendDash(tunnel.dash, m);
        if (m.event === "error") endDesktop(m.session);
        return;
      }
      if (m.t === "logs") {
        // Throttle, never hang up: dropping the batch un-acked makes the device re-send it after a pause, and its log is not lost.
        if (!hit(`logs:${ws.data.deviceId}`, 120, 60_000)) return;
        const id = ws.data.deviceId;
        db.transaction(() => {
          const ins = db.query("INSERT OR IGNORE INTO device_logs (device_id, seq, ts, level, msg) VALUES (?,?,?,?,?)");
          const now = Date.now();
          for (const e of m.entries) // device clocks are untrusted: clamp absurd timestamps
            ins.run(id, e.seq, Math.abs(e.ts - now) > 7 * 86400_000 ? now : e.ts, e.level, e.msg);
          db.query(`DELETE FROM device_logs WHERE device_id = ? AND seq <=
            (SELECT MAX(seq) FROM device_logs WHERE device_id = ?) - ?`).run(id, id, config.logKeep);
        })();
        ws.send(JSON.stringify({ t: "ack", seq: Math.max(...m.entries.map((e) => e.seq)) }));
        return;
      }
      if (m.t === "req") { // an agent using the account calendar through its device: allowlisted, and only ever about that device's own work
        const id = ws.data.deviceId;
        if (!hit(`devreq:${id}`, 120, 60_000)) { ws.send(JSON.stringify({ t: "res", id: m.id, ok: false, error: "slow down" })); return; }
        void deviceRequest(id, m.method, m.params).then(
          (result) => { try { ws.send(JSON.stringify({ t: "res", id: m.id, ok: true, result })); } catch {} },
          (e) => { try { ws.send(JSON.stringify({ t: "res", id: m.id, ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) })); } catch {} });
        return;
      }
      if (m.t === "job") { if (hit(`devjob:${ws.data.deviceId}`, 120, 60_000)) jobReport(ws.data.deviceId, m); return; }
      if (m.t === "notice") { // an agent asked a question or sent a notification: into the owner's inbox, and to their open dashboards
        if (!hit(`notice:${ws.data.deviceId}`, 60, 60_000)) return;
        const r = addNotice(ws.data.deviceId, m);
        if (r) broadcastNotice(r.userId, r.item);
        return;
      }
      if (m.t === "pf") return; // stream frames between devices travel on their own WebRTC channel (daemon/peerrtc.ts); the server no longer carries them
      if (m.t === "event") {
        if (hit(`evt:${ws.data.deviceId}`, 600, 60_000)) relayChange(ws.data.deviceId, m.ws, m.ev);
        return;
      }
      if (m.t === "hello") {
        db.query("UPDATE devices SET version = ?, protocol = ?, os = ?, arch = ?, last_seen = ? WHERE id = ?")
          .run(m.version, m.protocol, m.os, m.arch, Date.now(), ws.data.deviceId);
        if (m.idpk) { // its public identity key: a CHANGE is worth a record (a reinstall does it; so would a takeover), and the other devices will refuse the new key until their owner says yes
          const was = db.query<{ idpk: string; owner_id: number; name: string }, [string]>("SELECT idpk, owner_id, name FROM devices WHERE id = ?").get(ws.data.deviceId);
          if (was && was.idpk !== m.idpk) {
            db.query("UPDATE devices SET idpk = ? WHERE id = ?").run(m.idpk, ws.data.deviceId);
            if (was.idpk) audit(was.owner_id, "device_key_changed", `${was.name}: its encryption key changed (other devices will ask you to confirm the new one)`, ws.data.ip);
          }
        }
        if (ws.data.helloTimer) { clearTimeout(ws.data.helloTimer); ws.data.helloTimer = undefined; }
        if (!protocolOk(m.protocol, config.minDaemonProtocol)) { // too old to talk to: tell it why and what to update to
          ws.send(JSON.stringify({ t: "incompatible", minProtocol: config.minDaemonProtocol, latest: DAEMON_VERSION }));
          return ws.close(4002, "daemon too old");
        }
        if (requireSignedDaemons) {
          const rejectReason = verifyConnectingDaemon({
            version: m.version, protocol: m.protocol, os: m.os, arch: m.arch,
            exeSha256: m.exeSha256, signed: m.signed, serverRelease: signedRelease, keys: pubKeys,
          });
          if (rejectReason) {
            slog("daemon_unsigned_rejected", { device: ws.data.deviceId, version: m.version, protocol: m.protocol, os: m.os, arch: m.arch, ip: ws.data.ip, reason: rejectReason });
            const dev = db.query<{ owner_id: number; name: string }, [string]>("SELECT owner_id, name FROM devices WHERE id = ?").get(ws.data.deviceId);
            if (dev) audit(dev.owner_id, "daemon_unsigned_rejected", `${dev.name}: ${rejectReason}`.slice(0, 200), ws.data.ip);
            ws.send(JSON.stringify({ t: "incompatible", minProtocol: config.minDaemonProtocol, latest: DAEMON_VERSION, reason: rejectReason }));
            return ws.close(4002, "unsigned daemon rejected");
          }
        }
        activateDevice(ws as ServerWebSocket<DeviceData>);
        pushWatch(ws.data.deviceId); // now that we know its protocol
        deviceOnline(ws.data.deviceId); // its agent queue may have work waiting
      }
      else db.query("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now(), ws.data.deviceId);
    },
    close(ws, code) {
      if (ws.data.kind === "dash") {
        closeDesktopsForDash(ws as ServerWebSocket<DashData>);
        closeTerminalsForDash(ws as ServerWebSocket<DashData>);
        for (const d of closeDash(ws as ServerWebSocket<DashData>)) pushWatch(d);
        return;
      }
      if (ws.data.helloTimer) { clearTimeout(ws.data.helloTimer); ws.data.helloTimer = undefined; }
      if (conns.get(ws.data.deviceId) === ws) {
        broadcastOnline(ws.data.deviceId, false);
        closeTerminalsForDevice(ws.data.deviceId);
        closeDesktopsForDevice(ws.data.deviceId);
        slog("device_disconnected", { device: ws.data.deviceId, code });
        conns.delete(ws.data.deviceId); frameRelay.forget(ws.data.deviceId);
        failPending(ws.data.deviceId);
        db.query("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now(), ws.data.deviceId);
      }
    },
  },
});
console.log(`doroko server listening on http://${server.hostname}:${server.port} (public: ${config.origin})`);
setInterval(() => {
  try {
    for (const d of revalidate()) pushWatch(d);
    for (const [deviceId, device] of conns) {
      if (db.query("SELECT 1 FROM devices WHERE id = ?").get(deviceId)) continue;
      closeTerminalsForDevice(deviceId, "Device access was revoked.");
      closeDesktopsForDevice(deviceId, "Device access was revoked.");
      conns.delete(deviceId); failPending(deviceId);
      try { device.close(4001, "device removed"); } catch {}
    }
  } catch {}
}, 20_000).unref();
setInterval(() => { try { const n = pruneLogs(config.logKeep, config.logDays); if (n) slog("logs_pruned", { removed: n }); } catch {} }, 3_600_000).unref();
slog("start", { logKeep: config.logKeep, logDays: config.logDays, version: DAEMON_VERSION, protocol: PROTOCOL_VERSION, minDaemonProtocol: config.minDaemonProtocol, daemonBuilds: [...hashes.keys()].join(","), web: assets.size > 0 });
