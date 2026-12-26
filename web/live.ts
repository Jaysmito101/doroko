import { browserSigner } from "./accountkey.ts";
import { socketText } from "../shared/identity.ts";
import { useEffect, useState } from "preact/hooks";
import { initiateKeyExchange, type PqEnvelope, type PqSession } from "../shared/pqc.ts";
import { authenticate, checkDevice, deviceNameOf } from "./devicekeys.ts";
import { MAX_DASH_REQUEST_BYTES, parseDashEvent, type DashDesktopMsg, type DashEvent, type DashTerminalMsg } from "../shared/protocol.ts";
import { RPC_DEFAULT_TIMEOUT_MS, RPC_TIMEOUT_MS } from "../shared/rpc.ts";
import { browserRoutes, onRtcChange, closeAllChannels, configureRtc, rtcPairRequest, rtcRequest, rtcWake, setWatch } from "./rtcrpc.ts";
import { currentInbox, currentPqRoot, currentRevocations, proofFor } from "./accountkey.ts";
import type { RtcIceServer } from "../shared/rtcrpc.ts";

/** Events pages use to reload device and workspace data. */
export type LiveEvent = Extract<DashEvent, { t: "online" | "changed" | "notice" | "inbox_read" | "cal" }>;

const nameKey = (pk: string) => "doroko.browserName." + pk;
let browserPk = "";
function reportNetwork() {
  if (!sock || !open || !browserPk) return;
  let name = "";
  try { name = localStorage.getItem(nameKey(browserPk)) ?? ""; } catch {}
  sendObj(sock, { t: "network", name: name.slice(0, 64), routes: browserRoutes().slice(0, 128) });
}
export function nameBrowser(pk: string, name: string) {
  localStorage.setItem(nameKey(pk), name.trim());
  reportNetwork();
}
if (typeof window !== "undefined") {
  window.addEventListener("storage", e => { if (e.key === nameKey(browserPk)) reportNetwork(); });
  let timer: ReturnType<typeof setTimeout>;
  onRtcChange(() => { clearTimeout(timer); timer = setTimeout(reportNetwork, 200); });
}
let sock: WebSocket | null = null;
let open = false;
let retry = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = true;
let requestSeq = 0;
let wsSession: PqSession | null = null;
let wsTx: Promise<void> = Promise.resolve();
let wsRx: Promise<void> = Promise.resolve();
const devSessions = new Map<string, PqSession>();
const devHandshakes = new Map<string, Promise<PqSession>>();

const listeners = new Set<(e: LiveEvent) => void>();
const terminalListeners = new Set<(e: Extract<DashEvent, { t: "terminal" }>) => void>();
const desktopListeners = new Set<(e: Extract<DashEvent, { t: "desktop" }>) => void>();
const watches = new Map<string, number>(); // "dev/ws" -> how many components watch it

type PendingRequest = {
  body: Record<string, unknown>;
  sent: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};
const pendingRequests = new Map<string, PendingRequest>();
const MAX_PENDING_REQUESTS = 128;

export const liveActive = () => open;

/** Whether the dashboard socket is open, and whether it ever has been this page load (for the app's connecting screen). */
let everOpen = false;
const connListeners = new Set<() => void>();
const emitConn = () => connListeners.forEach((f) => f());
export function useLiveConnection() {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); connListeners.add(f); return () => { connListeners.delete(f); }; }, []);
  return { connected: open, everConnected: everOpen };
}

function inUse() { return listeners.size > 0 || terminalListeners.size > 0 || desktopListeners.size > 0 || watches.size > 0 || pendingRequests.size > 0; }

function sendObj(s: WebSocket, obj: Record<string, unknown>): boolean {
  const sess = wsSession;
  if (!sess) return false;
  const run = async () => {
    if (sock !== s || s.readyState !== 1) return;
    try {
      const env = await sess.encrypt("c", obj);
      if (sock === s && s.readyState === 1) s.send(JSON.stringify({ t: "e2e", ...env }));
    } catch {}
  };
  wsTx = wsTx.then(run, run);
  return true;
}

/** What this tab watches goes to each device over its own direct channel (web/rtcrpc.ts), and its changes come back the same way. */
let watchedDevs = new Set<string>();
function sendSubs() {
  const byDev = new Map<string, string[]>();
  for (const k of [...watches.keys()].slice(0, 20)) { const [dev, ws] = k.split("/") as [string, string]; byDev.set(dev, [...(byDev.get(dev) ?? []), ws]); }
  for (const dev of watchedDevs) if (!byDev.has(dev)) setWatch(dev, []);
  for (const [dev, list] of byDev) setWatch(dev, list.sort());
  watchedDevs = new Set(byDev.keys());
}

function flushRpc() {
  if (!sock || !open) return;
  for (const p of pendingRequests.values()) {
    if (p.sent) continue;
    if (sendObj(sock, p.body)) p.sent = true;
    else return;
  }
}

function settleRequest(id: string, settle: (p: PendingRequest) => void) {
  const p = pendingRequests.get(id);
  if (!p) return;
  pendingRequests.delete(id);
  clearTimeout(p.timer);
  settle(p);
  release();
}

function failPendingRequests(error: Error, sentOnly = false) {
  for (const [id, p] of pendingRequests) {
    if (!sentOnly || p.sent) settleRequest(id, (pending) => pending.reject(error));
  }
}

function dispatchDashEvent(e: DashEvent) {
  if (e.t === "rpc_res") {
    settleRequest(e.id, (p) => e.ok ? p.resolve(e.result) : p.reject(new Error(e.error)));
    return;
  }
  if (e.t === "api_res") {
    settleRequest(e.id, (p) => p.resolve({ ok: e.status >= 200 && e.status < 300, status: e.status, data: e.data }));
    return;
  }
  if (e.t === "terminal" || e.t === "notice" || e.t === "inbox_read") return;
  if (e.t === "desktop") { desktopListeners.forEach((f) => f(e)); return; }
  if (e.t === "e2e" || e.t === "e2e_open") return;
  if (e.t === "online" && e.online) rtcWake(e.dev); // a device that just came back: try it now, not after a backoff
  listeners.forEach((f) => f(e));
}

function connect() {
  if (stopped || sock) return;
  let s: WebSocket;
  try { s = new WebSocket(location.origin.replace(/^http/, "ws") + "/ws/dashboard"); } catch { return schedule(); }
  sock = s;
  wsSession = null;
  let pendingKx: ReturnType<typeof initiateKeyExchange> | null = null;
  let handshakeFinishing = false;
  let earlyEncrypted: Extract<DashEvent, { t: "e2e" }>[] = [];

  const receiveEncrypted = (env: Extract<DashEvent, { t: "e2e" }>, pq: PqSession) => {
    const step = async () => {
      try {
        const inner = await pq.decrypt<unknown>("s", env);
        const parsed = parseDashEvent(JSON.stringify(inner));
        if (parsed && parsed.t !== "e2e" && parsed.t !== "e2e_open") dispatchDashEvent(parsed);
      } catch {
        try { s.close(1008, "bad e2e frame"); } catch {}
      }
    };
    wsRx = wsRx.then(step, step);
  };

  let challenged = false;
  s.onmessage = (m) => {
    if (!challenged) {
      challenged = true;
      void (async () => {
        const { t, nonce } = JSON.parse(String(m.data));
        if (t !== "challenge" || typeof nonce !== "string") throw new Error("Invalid challenge");
        const signer = await browserSigner();
        if (!signer) { s.close(4003, "signed out"); return; }
        const { root, pk } = signer;
        if (sock !== s) return;
        browserPk = pk;
        pendingKx = initiateKeyExchange();
        const offer = pendingKx.offer;
        const sig = await signer.sign(socketText(location.origin, nonce, root, pk, offer));
        if (sock === s && s.readyState === 1) s.send(JSON.stringify({ t: "e2e_open", ...offer, root, pk, sig }));
      })().catch(() => s.close(1008, "handshake failed"));
      return;
    }
    const e = parseDashEvent(String(m.data));
    if (!e) { try { s.close(1008, "invalid dashboard frame"); } catch {} return; }
    if (e.t === "e2e_open") {
      const kx = pendingKx;
      pendingKx = null;
      if (!kx || wsSession || sock !== s) { try { s.close(1008, "unexpected e2e handshake"); } catch {} return; }
      handshakeFinishing = true;
      void kx.finish(e).then((pq) => {
        if (sock !== s || s.readyState !== 1) return;
        wsSession = pq;
        handshakeFinishing = false;
        open = true; everOpen = true; emitConn();
        rtcWake(); // direct channels that failed while the server was away can be set up again now
        retry = 0;
        reportNetwork();
        sendSubs();
        flushRpc();
        for (const env of earlyEncrypted) receiveEncrypted(env, pq);
        earlyEncrypted = [];
      }).catch(() => { handshakeFinishing = false; try { s.close(1008, "e2e handshake failed"); } catch {} });
      return;
    }
    if (e.t === "e2e") {
      const pq = wsSession;
      if (!pq || sock !== s) {
        if ((pendingKx || handshakeFinishing) && earlyEncrypted.length < 32) { earlyEncrypted.push(e); return; }
        try { s.close(1008, "e2e session not opened"); } catch {}
        return;
      }
      receiveEncrypted(e, pq);
      return;
    }
    try { s.close(1008, "unencrypted dashboard frame"); } catch {}
  };
  s.onclose = (ev) => {
    if (sock !== s) return;
    open = false; emitConn();
    sock = null;
    wsSession = null;
    if (ev.code === 4003) {
      failPendingRequests(new Error("session ended"));
      closeAllChannels(); // signed out: the direct device channels end with the session
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      window.dispatchEvent(new Event("doroko:unauth"));
      return;
    }
    if (ev.code === 1008 && ev.reason === "slow down") { // rate limited: back off and reconnect, do not give up for good
      failPendingRequests(new Error("slow down: too many requests, retrying shortly"), true);
      retry = Math.max(retry, 3);
      if (inUse()) schedule(); else stopped = true;
      return;
    }
    if (ev.code === 4000 || ev.code === 1008) {
      failPendingRequests(new Error(ev.code === 4000 ? "too many dashboard tabs" : "dashboard connection rejected the request"));
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    failPendingRequests(new Error("dashboard connection lost"), true); // do not retry a call that may already have run
    if (inUse()) schedule();
    else stopped = true;
  };
  s.onerror = () => {}; // onclose follows
}

function schedule() {
  if (stopped || !inUse()) return;
  clearTimeout(timer);
  timer = setTimeout(() => { timer = undefined; connect(); }, Math.min(30_000, 1000 * 2 ** Math.min(retry++, 5)) * (0.7 + Math.random() * 0.6));
}

function retain() {
  if (stopped) stopped = false;
  if (!sock && !timer) connect();
}

function release() {
  if (inUse()) return;
  stopped = true;
  clearTimeout(timer);
  timer = undefined;
  const s = sock;
  sock = null;
  open = false;
  wsSession = null;
  s?.close(1000);
}

// A phone that was in the background (or lost signal) comes back: reconnect now instead of waiting out the retry delay.
function wake() {
  if (typeof document === "undefined" || (document.hidden) || stopped || !inUse() || (sock && open)) return;
  retry = 0; clearTimeout(timer); timer = undefined;
  if (!sock) connect();
}
if (typeof document !== "undefined") { document.addEventListener("visibilitychange", wake); addEventListener("online", wake); }

function rawDashRpc<T = unknown>(deviceId: string, method: string, params: Record<string, unknown> = {}, timeoutOverride?: number): Promise<T> {
  requestSeq = (requestSeq + 1) % 0x7fffffff;
  const id = `${Date.now().toString(36)}_${requestSeq.toString(36)}`;
  const body = { t: "rpc", id, dev: deviceId, method, params };
  const payload = JSON.stringify(body);
  if (payload.length > MAX_DASH_REQUEST_BYTES || new TextEncoder().encode(payload).byteLength > MAX_DASH_REQUEST_BYTES)
    return Promise.reject(new Error("device request is too large"));
  const timeout = (timeoutOverride ?? RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS) + 10_000;
  return new Promise<T>((resolve, reject) => {
    if (pendingRequests.size >= MAX_PENDING_REQUESTS) { reject(new Error("too many pending dashboard requests")); return; }
    const timer = setTimeout(() => settleRequest(id, (p) => p.reject(new Error("device request timed out"))), timeout);
    pendingRequests.set(id, {
      body,
      sent: false,
      timer,
      resolve: (result) => resolve(result as T),
      reject,
    });
    retain();
    flushRpc();
  });
}

async function ensureDeviceE2e(deviceId: string): Promise<PqSession> {
  const cached = devSessions.get(deviceId);
  if (cached) return cached;
  const inflight = devHandshakes.get(deviceId);
  if (inflight) return inflight;
  const task = (async () => {
    const { kx, ans } = await offerDeviceE2e(deviceId);
    // the device must prove it is the device (see web/devicekeys.ts)
    const o = await authenticate({ deviceId, deviceName: deviceNameOf(deviceId), kind: "rpc", scope: String(ans?.sid ?? ""), offer: kx.offer, answer: ans, auth: ans?.auth, requireSigned: true });
    if (!o.ok) throw new Error(o.message);
    const sess = await kx.finish(ans);
    devSessions.set(deviceId, sess);
    return sess;
  })().finally(() => devHandshakes.delete(deviceId));
  devHandshakes.set(deviceId, task);
  return task;
}

async function offerDeviceE2e(deviceId: string) {
  const kx = initiateKeyExchange();
  try {
    const client = await proofFor(deviceId, "rpc", kx.offer);
    const revoked = client ? await currentRevocations() : undefined;
    const inbox = client ? await currentInbox() : undefined;
    const pqRoot = client ? await currentPqRoot() : undefined;
    const ans = await rawDashRpc<Parameters<typeof kx.finish>[0] & { auth?: unknown }>(
      deviceId, "e2e.open", { ...kx.offer, ...(client ? { client } : {}), ...(revoked ? { revoked } : {}), ...(inbox ? { inbox } : {}), ...(pqRoot ? { pqRoot } : {}) }, 20_000);
    return { kx, ans };
  } catch (e) {
    if (e instanceof Error && /invalid rpc|unknown method|invalid request/i.test(e.message)) {
      throw new Error("Update Doroko on this device before connecting.");
    }
    throw e;
  }
}

export async function devicePairRpc<T>(deviceId: string, method: "account.status" | "account.pin", params: Record<string, unknown>, expectedKey?: string): Promise<{ result: T; idpk: string }> {
  const { kx, ans } = await offerDeviceE2e(deviceId);
  const peer = await checkDevice({ deviceId, kind: "rpc", scope: String(ans?.sid ?? ""), offer: kx.offer, answer: ans, auth: ans?.auth, requireSigned: true, pairing: true });
  if (!peer.ok) throw new Error(peer.message);
  if (!peer.idpk || (expectedKey && peer.idpk !== expectedKey)) throw new Error("The device key changed. Start pairing again and check the code on the device.");
  const session = await kx.finish(ans);
  const result = await rtcPairRequest<T>(deviceId, (_id, setup) => relayRequest(deviceId, session, "rtc.open", setup), method, params);
  return { result, idpk: peer.idpk };
}

/**
 * A device request. It travels over the tab's direct, end-to-end encrypted WebRTC channel to the device (web/rtcrpc.ts); the server only
 * relays that channel's encrypted setup. Daemons without direct channels are no longer supported (they update themselves when they connect).
 */
export async function dashboardRpc<T = unknown>(deviceId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  return rtcRequest<T>(deviceId, method, params);
}

const owners = new Map<string, string>();
function terminalEvent(dev: string, event?: unknown) {
  if (!event) {
    for (const [session, owner] of owners) if (owner === dev)
      terminalEvent(dev, { t: "terminal", session, event: "error", message: "Direct device connection closed." });
    return;
  }
  const e = parseDashEvent(JSON.stringify(event));
  if (e?.t !== "terminal" || owners.get(e.session) !== dev) return;
  if (e.event === "exit" || e.event === "error") owners.delete(e.session);
  terminalListeners.forEach(f => f(e));
}

configureRtc({
  onTerminal: terminalEvent,
  onChange: (dev, ws, kind) => { if (kind === "fs" || kind === "git" || kind === "chat" || kind === "continuous" || kind === "notes") listeners.forEach((f) => f({ t: "changed", dev, ws, ev: kind })); },
  signal: (deviceId, params) => relayCall(deviceId, "rtc.open", params as unknown as Record<string, unknown>),
  ice: async () => {
    const r = await dashboardApi<{ iceServers?: RtcIceServer[] }>("/api/ice", "GET", undefined);
    return r.ok && Array.isArray(r.data?.iceServers) ? r.data.iceServers : [];
  },
});

/** One request through the device E2E session the server relays: the direct channel's setup (and requests to a daemon too old for one). */
async function relayCall<T = unknown>(deviceId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const sess = await ensureDeviceE2e(deviceId);
    try {
      return await relayRequest<T>(deviceId, sess, method, params);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (attempt === 0 && /unknown e2e session|mismatched e2e session|replayed|out-of-window/i.test(msg)) {
        devSessions.delete(deviceId);
        continue;
      }
      throw e;
    }
  }
  throw new Error("e2e handshake failed");
}

async function relayRequest<T>(deviceId: string, sess: PqSession, method: string, params: Record<string, unknown>): Promise<T> {
  const env = await sess.encrypt("c", { method, params });
  const resEnv = await rawDashRpc<PqEnvelope>(deviceId, "e2e.rpc", env, RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS);
  const inner = await sess.decrypt<{ ok: boolean; result?: T; error?: string }>("s", resEnv);
  if (!inner.ok) throw new Error(inner.error ?? "device error");
  return inner.result as T;
}

export type DashboardApiResult<T> = { ok: boolean; status: number; data: T };
export function dashboardApi<T = any>(path: string, method: string, body: unknown): Promise<DashboardApiResult<T>> {
  requestSeq = (requestSeq + 1) % 0x7fffffff;
  const id = `${Date.now().toString(36)}_${requestSeq.toString(36)}`;
  const reqBody = { t: "api", id, path, method, body };
  const payload = JSON.stringify(reqBody);
  if (payload.length > MAX_DASH_REQUEST_BYTES || new TextEncoder().encode(payload).byteLength > MAX_DASH_REQUEST_BYTES)
    return Promise.reject(new Error("dashboard request is too large"));
  return new Promise<DashboardApiResult<T>>((resolve, reject) => {
    if (pendingRequests.size >= MAX_PENDING_REQUESTS) { reject(new Error("too many pending dashboard requests")); return; }
    const timer = setTimeout(() => settleRequest(id, (p) => p.reject(new Error("dashboard request timed out"))), 60_000);
    pendingRequests.set(id, {
      body: reqBody,
      sent: false,
      timer,
      resolve: (result) => resolve(result as DashboardApiResult<T>),
      reject,
    });
    retain();
    flushRpc();
  });
}

/** Keep the authenticated dashboard socket open while a terminal view is mounted. */
export function subscribeTerminals(fn: (e: Extract<DashEvent, { t: "terminal" }>) => void) {
  terminalListeners.add(fn);
  retain();
  return () => { terminalListeners.delete(fn); release(); };
}

/** Terminal and browser signaling use the direct RPC channel; shell input and output use the direct peer DataChannel. */
export function sendTerminal(message: DashTerminalMsg): boolean {
  const { dev, session, action } = message;
  if (action === "open") owners.set(session, dev);
  else if (owners.get(session) !== dev) return false;
  if (action === "close") owners.delete(session);
  void rtcRequest(dev, "terminal.signal", message).catch(error =>
    terminalEvent(dev, { t: "terminal", session, event: "error", message: String(error).slice(0, 500) }));
  return true;
}

/** Keep the authenticated dashboard socket open and receive signaling while a desktop view is mounted. */
export function subscribeDesktop(fn: (e: Extract<DashEvent, { t: "desktop" }>) => void) {
  desktopListeners.add(fn);
  retain();
  return () => { desktopListeners.delete(fn); release(); };
}

/** SDP only: screen frames travel over the peer-to-peer WebRTC data channel. */
export function sendDesktop(message: DashDesktopMsg): boolean {
  const payload = JSON.stringify(message);
  if (payload.length > MAX_DASH_REQUEST_BYTES || new TextEncoder().encode(payload).byteLength > MAX_DASH_REQUEST_BYTES) return false;
  if (!sock || !open) { retain(); return false; }
  return sendObj(sock, message);
}

/** Calls `fn` for every live event while the component is mounted. */
export function useLiveEvents(fn: (e: LiveEvent) => void, deps: unknown[] = []) {
  useEffect(() => {
    const f = (e: LiveEvent) => fn(e);
    listeners.add(f);
    retain();
    return () => { listeners.delete(f); release(); };
  }, deps);
}

/** Ask the device to watch this workspace while the component is mounted. */
export function useWatch(dev: string, ws: string) {
  useEffect(() => {
    const k = dev + "/" + ws;
    watches.set(k, (watches.get(k) ?? 0) + 1);
    retain();
    sendSubs();
    return () => {
      const n = (watches.get(k) ?? 1) - 1;
      if (n <= 0) watches.delete(k); else watches.set(k, n);
      sendSubs();
      release();
    };
  }, [dev, ws]);
}
