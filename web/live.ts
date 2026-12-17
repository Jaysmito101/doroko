import { useEffect, useState } from "preact/hooks";
import { MAX_DASH_REQUEST_BYTES, parseDashEvent, type DashDesktopMsg, type DashEvent, type DashTerminalMsg } from "../shared/protocol.ts";
import { RPC_DEFAULT_TIMEOUT_MS, RPC_TIMEOUT_MS } from "../shared/rpc.ts";

/** Events pages use to reload device and workspace data. */
export type LiveEvent = Extract<DashEvent, { t: "online" | "changed" | "notice" | "cal" }>;

let sock: WebSocket | null = null;
let open = false;
let retry = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = true;
let requestSeq = 0;
const listeners = new Set<(e: LiveEvent) => void>();
const terminalListeners = new Set<(e: Extract<DashEvent, { t: "terminal" }>) => void>();
const desktopListeners = new Set<(e: Extract<DashEvent, { t: "desktop" }>) => void>();
const watches = new Map<string, number>(); // "dev/ws" -> how many components watch it

type PendingRequest = {
  payload: string;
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

function sendSubs() {
  if (!sock || !open) return;
  const items = [...watches.keys()].slice(0, 20).map((k) => { const [dev, ws] = k.split("/"); return { dev, ws }; });
  try { sock.send(JSON.stringify({ t: "sub", items })); } catch {}
}

function flushRpc() {
  if (!sock || !open) return;
  for (const p of pendingRequests.values()) {
    if (p.sent) continue;
    try { sock.send(p.payload); p.sent = true; } catch { return; }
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

function connect() {
  if (stopped || sock) return;
  let s: WebSocket;
  try { s = new WebSocket(location.origin.replace(/^http/, "ws") + "/ws/dashboard"); } catch { return schedule(); }
  sock = s;
  s.onopen = () => {
    if (sock !== s) return;
    open = true; everOpen = true; emitConn();
    retry = 0;
    sendSubs();
    flushRpc();
  };
  s.onmessage = (m) => {
    const e = parseDashEvent(String(m.data));
    if (!e) return;
    if (e.t === "rpc_res") {
      settleRequest(e.id, (p) => e.ok ? p.resolve(e.result) : p.reject(new Error(e.error)));
      return;
    }
    if (e.t === "api_res") {
      settleRequest(e.id, (p) => p.resolve({ ok: e.status >= 200 && e.status < 300, status: e.status, data: e.data }));
      return;
    }
    if (e.t === "terminal") { terminalListeners.forEach((f) => f(e)); return; }
    if (e.t === "desktop") { desktopListeners.forEach((f) => f(e)); return; }
    if (e.t === "hello") return;
    listeners.forEach((f) => f(e));
  };
  s.onclose = (ev) => {
    if (sock !== s) return;
    open = false; emitConn();
    sock = null;
    if (ev.code === 4003) {
      failPendingRequests(new Error("session ended"));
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
  s?.close(1000);
}

// A phone that was in the background (or lost signal) comes back: reconnect now instead of waiting out the retry delay.
function wake() {
  if (typeof document === "undefined" || (document.hidden) || stopped || !inUse() || (sock && open)) return;
  retry = 0; clearTimeout(timer); timer = undefined;
  if (!sock) connect();
}
if (typeof document !== "undefined") { document.addEventListener("visibilitychange", wake); addEventListener("online", wake); }

/** Send an allowlisted device RPC over the authenticated dashboard websocket. */
export function dashboardRpc<T = unknown>(deviceId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  requestSeq = (requestSeq + 1) % 0x7fffffff;
  const id = `${Date.now().toString(36)}_${requestSeq.toString(36)}`;
  const payload = JSON.stringify({ t: "rpc", id, dev: deviceId, method, params });
  if (payload.length > MAX_DASH_REQUEST_BYTES || new TextEncoder().encode(payload).byteLength > MAX_DASH_REQUEST_BYTES)
    return Promise.reject(new Error("device request is too large"));
  const timeout = (RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS) + 10_000;
  return new Promise<T>((resolve, reject) => {
    if (pendingRequests.size >= MAX_PENDING_REQUESTS) { reject(new Error("too many pending dashboard requests")); return; }
    const timer = setTimeout(() => settleRequest(id, (p) => p.reject(new Error("device request timed out"))), timeout);
    pendingRequests.set(id, {
      payload,
      sent: false,
      timer,
      resolve: (result) => resolve(result as T),
      reject,
    });
    retain();
    flushRpc();
  });
}

export type DashboardApiResult<T> = { ok: boolean; status: number; data: T };
export function dashboardApi<T = any>(path: string, method: string, body: unknown, csrf: string): Promise<DashboardApiResult<T>> {
  requestSeq = (requestSeq + 1) % 0x7fffffff;
  const id = `${Date.now().toString(36)}_${requestSeq.toString(36)}`;
  const payload = JSON.stringify({ t: "api", id, path, method, csrf, body });
  if (payload.length > MAX_DASH_REQUEST_BYTES || new TextEncoder().encode(payload).byteLength > MAX_DASH_REQUEST_BYTES)
    return Promise.reject(new Error("dashboard request is too large"));
  return new Promise<DashboardApiResult<T>>((resolve, reject) => {
    if (pendingRequests.size >= MAX_PENDING_REQUESTS) { reject(new Error("too many pending dashboard requests")); return; }
    const timer = setTimeout(() => settleRequest(id, (p) => p.reject(new Error("dashboard request timed out"))), 60_000);
    pendingRequests.set(id, {
      payload,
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

/** Interactive terminal frames use the live socket directly so typing does not become one RPC per keystroke. */
export function sendTerminal(message: DashTerminalMsg): boolean {
  const payload = JSON.stringify(message);
  if (payload.length > MAX_DASH_REQUEST_BYTES || new TextEncoder().encode(payload).byteLength > MAX_DASH_REQUEST_BYTES) return false;
  if (!sock || !open) { retain(); return false; }
  try { sock.send(payload); return true; } catch { return false; }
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
  try { sock.send(payload); return true; } catch { return false; }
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
