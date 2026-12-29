import { browserSigner } from "./accountkey.ts";
import { socketText } from "../shared/identity.ts";
import { useEffect, useState } from "preact/hooks";
import { initiateKeyExchange, type PqEnvelope, type PqSession } from "../shared/pqc.ts";
import { authenticate, checkDevice, deviceNameOf } from "./devicekeys.ts";
import { MAX_DASH_REQUEST_BYTES, parseDashEvent, type DashEvent, type DashTerminalMsg } from "../shared/protocol.ts";
import { RPC_DEFAULT_TIMEOUT_MS, RPC_TIMEOUT_MS } from "../shared/rpc.ts";
import { firstWay, ordered } from "../shared/meet.ts";
import type { Meeting } from "../shared/meeting.ts";
import { SETUP_LABEL } from "../shared/setup.ts";
import { STATIC } from "./build.ts";
import { behindWay, meeting, meetSettings } from "./meetcopy.ts";
import { anyOpen, browserRoutes, onRtcChange, closeAllChannels, configureRtc, introductions, noteMet, reachable, rtcPairRequest, rtcRequest, rtcRoute, rtcWake, setWatch } from "./rtcrpc.ts";
import { RelayPipe, type RelayIn } from "../shared/relay.ts";
import { currentInbox, currentPqRoot, currentRevocations, proofFor } from "./accountkey.ts";
import { turnCopy } from "./turncopy.ts";

/** Events pages use to reload device and workspace data. */
export type LiveEvent = Extract<DashEvent, { t: "online" | "changed" | "notice" | "inbox_read" }>;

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
  onRtcChange(() => { clearTimeout(timer); timer = setTimeout(() => { reportNetwork(); tellOnline(); if (STATIC) emitConn(); }, 200); });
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

/** Whether changes arrive by themselves: over the channel to this device, or (without one named) over any. */
export const liveActive = (dev?: string) => dev ? !!rtcRoute(dev) : open || anyOpen();

/** The server cannot be reached right now: what it would have said may be shown from this browser's copy instead. */
export class ServerAway extends Error { constructor() { super(STATIC ? "This needs a Doroko server, and this app runs without one." : "The Doroko server cannot be reached right now."); this.name = "ServerAway"; } }
let away = STATIC, awayTimer: ReturnType<typeof setTimeout> | undefined;
function setAway(v: boolean) {
  clearTimeout(awayTimer);
  if (away === v) return;
  away = v; emitConn(); tellOnline();
  if (!v) return;
  for (const [id, p] of pendingRequests) if (!p.sent && p.body.t === "api" && p.body.method === "GET") settleRequest(id, (r) => r.reject(new ServerAway())); // there may be a copy here to show
  tried.clear(); void knock();
}

/**
 * Whether a device can be used now: the server says it is connected, or this tab reaches it without the server. While the server is away
 * only the second counts.
 */
const connectedToServer = new Set<string>(), mustUpdate = new Set<string>(), shownOnline = new Map<string, boolean>();
export const deviceOnline = (dev: string) => !mustUpdate.has(dev) && ((!away && connectedToServer.has(dev)) || reachable(dev));
/** The server's list of devices, and which of them it has a connection to. One that must update first is reached for that, and counts as offline. */
export function noteDevices(list: { id: string; online: boolean; refused?: boolean }[]) {
  connectedToServer.clear(); mustUpdate.clear();
  for (const d of list) if (d.refused) mustUpdate.add(d.id);
  for (const d of list) if (d.online) connectedToServer.add(d.id);
  shownOnline.clear();
  for (const d of list) shownOnline.set(d.id, deviceOnline(d.id));
  void knock();
}
/** Pages load the devices again when one of them came or went, however this tab knows. */
function tellOnline() {
  for (const [dev, was] of shownOnline) {
    const online = deviceOnline(dev);
    if (online === was) continue;
    shownOnline.set(dev, online);
    listeners.forEach((f) => f({ t: "online", dev, online }));
  }
}

/** Names or versions in the list of devices changed: whoever shows it loads it again. */
export function devicesChanged() {
  for (const [dev, online] of shownOnline) return listeners.forEach((f) => f({ t: "online", dev, online }));
}

/** Whether the dashboard socket is open, and whether it ever has been this page load (for the app's connecting screen). */
let everOpen = false;
const connListeners = new Set<() => void>();
const emitConn = () => connListeners.forEach((f) => f());
export function useLiveConnection() {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); connListeners.add(f); return () => { connListeners.delete(f); }; }, []);
  return { connected: STATIC ? anyOpen() : open, everConnected: everOpen || STATIC, away };
}

function inUse() { return listeners.size > 0 || terminalListeners.size > 0 || watches.size > 0 || pendingRequests.size > 0; }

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
  if (e.t === "e2e" || e.t === "e2e_open") return;
  if (e.t === "relay") { pipes.get(e.ch)?.receive(e); return; }
  if (e.t === "online") {
    if (e.online) { connectedToServer.add(e.dev); mustUpdate.delete(e.dev); rtcWake(e.dev); } // a device that just came back: try it now, not after a backoff
    else connectedToServer.delete(e.dev);
    shownOnline.set(e.dev, deviceOnline(e.dev));
  }
  listeners.forEach((f) => f(e));
}

// ---------------- channels through the server's relay (shared/relay.ts) ----------------
const pipes = new Map<string, RelayPipe>();
function openPipe(dev: string, ch: string): RelayPipe {
  if (!sock || !open) throw new ServerAway();
  const s = sock;
  const pipe = new RelayPipe(ch, (body) => { if (sock !== s || !open || !sendObj(s, { t: "relay", ch, to: dev, ...body } satisfies Omit<RelayIn, "from"> & { to: string })) throw new ServerAway(); });
  for (const [k, p] of pipes) if (!p.open) pipes.delete(k);
  pipes.set(ch, pipe);
  return pipe;
}
function dropPipes() { const all = [...pipes.values()]; pipes.clear(); for (const p of all) p.finish("the connection to the server was lost"); }

function connect() {
  if (STATIC || stopped || sock) return;
  clearTimeout(awayTimer);
  if (!away) awayTimer = setTimeout(() => { if (!open) setAway(true); }, 5000);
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
        if (sock === s && s.readyState === 1) s.send(JSON.stringify({ t: "e2e_open", ...offer, root, pk, sig, cred: signer.cred, ...(signer.revoked ? { revoked: signer.revoked } : {}) }));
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
        const back = everOpen || away; // what this page shows is from before, or from this browser's copy: load it again
        open = true; everOpen = true; setAway(false); emitConn();
        if (back) setTimeout(() => dispatchEvent(new Event("doroko:refresh")), 100 + Math.random() * 1000);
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
    const never = !open;
    open = false; emitConn();
    sock = null;
    wsSession = null;
    dropPipes();
    if (never && ev.code !== 4003) setAway(true); // a connection that was open is most likely back in a moment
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
  clearTimeout(awayTimer);
  const s = sock;
  sock = null;
  open = false;
  wsSession = null;
  dropPipes();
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
  if (STATIC) return Promise.reject(new ServerAway());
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

/**
 * One sealed setup request to a device: through one this tab is already connected to, the owner's relays or the server, in the order they
 * chose (shared/meet.ts). Any of them only carries it: the device proves itself, and so does this browser.
 */
/** A device being added without a server (web/setupdevice.ts) is only where its one-time code says. */
let adding: { dev: string; meeting: Meeting } | undefined;
export const addThrough = (a: { dev: string; meeting: Meeting } | undefined) => { adding = a; };
async function setupRpc<T>(deviceId: string, method: "e2e.open" | "e2e.rpc", params: Record<string, unknown>, timeout: number): Promise<T> {
  if (adding?.dev === deviceId) return (await adding.meeting.ask<T>(SETUP_LABEL, method, params, Math.min(timeout, 20_000))).value;
  const relays = await meeting().catch(() => undefined), mode = (await meetSettings())?.mode ?? "off", behind = await behindWay<T>(deviceId, method, params, Math.min(timeout, 20_000)).catch(() => undefined);
  const r = await firstWay<T>(ordered<T>(mode, {
    device: introductions<T>(deviceId, method, params),
    ...(relays ? { relay: () => relays.ask<T>(deviceId, method, params, Math.min(timeout, 20_000)) } : {}),
    server: STATIC ? undefined : async () => {
      if (away && relays) throw new ServerAway(); // nothing to wait for: when it is back, everything is tried again
      return { value: await rawDashRpc<T>(deviceId, method, params, timeout), via: { by: "server" } };
    },
    behind,
  }), { final: (e) => /(?:unknown|mismatched) e2e session/i.test(String(e)) }); // the device's own word: another way there gets the same answer
  if (method === "e2e.rpc") noteMet(deviceId, r.via);
  return r.value;
}

/**
 * With relays on, a device is online when either side knows it: the server has a connection to it, or it answers through the relays. So look
 * there for those the server does not have (all of them, while it is away), a few at a time and ever more rarely when one does not answer.
 * One that is found leads to the others.
 */
const KNOCK_MS = 30_000, KNOCK_MAX_MS = 10 * 60_000;
let knocking = false;
const tried = new Map<string, { at: number; n: number }>();
const missing = () => [...shownOnline.keys()].filter((d) => {
  const t = tried.get(d);
  return !mustUpdate.has(d) && !deviceOnline(d) && (!t || Date.now() - t.at >= Math.min(KNOCK_MAX_MS, KNOCK_MS * 2 ** (t.n - 1)));
});
async function knock() {
  if (knocking || typeof document === "undefined" || document.hidden || !missing().length) return;
  knocking = true;
  try {
    if (!await meeting()) return;
    for (let some = missing().slice(0, 3); some.length; some = missing().slice(0, 3)) {
      for (const d of some) tried.set(d, { at: Date.now(), n: (tried.get(d)?.n ?? 0) + 1 });
      const found = await Promise.any(some.map((d) => dashboardRpc(d, "mesh.list").then(() => { tried.delete(d); }))).then(() => true, () => false);
      if (found) await new Promise((r) => setTimeout(r, 1500)); // it says whom it can introduce
    }
  } finally { knocking = false; }
}
/** This one was just added: look for it now. */
export const lookFor = (dev: string) => { tried.delete(dev); if (!shownOnline.has(dev)) shownOnline.set(dev, false); void knock(); };
if (typeof document !== "undefined") {
  setInterval(() => void knock(), KNOCK_MS / 2);
  addEventListener("online", () => { tried.clear(); void knock(); });
  document.addEventListener("visibilitychange", () => void knock());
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
    const ans = await setupRpc<Parameters<typeof kx.finish>[0] & { auth?: unknown }>(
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
    const { ice: servers } = await turnCopy();
    if (away) return { servers, relay: false, sure: false };
    // No answer in time: the server is away and could carry nothing, but the owner's own relays still work.
    const r = await Promise.race([dashboardApi<{ on?: boolean }>("/api/account/relay", "GET", undefined).catch(() => null), new Promise<null>((done) => setTimeout(() => done(null), 5_000))]);
    return { servers, relay: r?.ok === true && r.data?.on === true, sure: r?.ok === true };
  },
  relay: openPipe,
  busy: (dev) => [...owners.values()].includes(dev),
  // What this device would have pushed while its channel was gone: ask for all of it again.
  onBack: (dev) => {
    for (const k of watches.keys()) if (k.startsWith(dev + "/")) for (const ev of ["chat", "continuous", "fs", "git", "notes"] as const) listeners.forEach((f) => f({ t: "changed", dev, ws: k.slice(dev.length + 1), ev }));
    window.dispatchEvent(new Event("doroko:inbox"));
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
  const resEnv = await setupRpc<PqEnvelope>(deviceId, "e2e.rpc", env, RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS);
  const inner = await sess.decrypt<{ ok: boolean; result?: T; error?: string }>("s", resEnv);
  if (!inner.ok) throw new Error(inner.error ?? "device error");
  return inner.result as T;
}

export type DashboardApiResult<T> = { ok: boolean; status: number; data: T };
export function dashboardApi<T = any>(path: string, method: string, body: unknown): Promise<DashboardApiResult<T>> {
  if (STATIC) return Promise.reject(new ServerAway());
  requestSeq = (requestSeq + 1) % 0x7fffffff;
  const id = `${Date.now().toString(36)}_${requestSeq.toString(36)}`;
  const reqBody = { t: "api", id, path, method, body };
  const payload = JSON.stringify(reqBody);
  if (payload.length > MAX_DASH_REQUEST_BYTES || new TextEncoder().encode(payload).byteLength > MAX_DASH_REQUEST_BYTES)
    return Promise.reject(new Error("dashboard request is too large"));
  return new Promise<DashboardApiResult<T>>((resolve, reject) => {
    if (pendingRequests.size >= MAX_PENDING_REQUESTS) { reject(new Error("too many pending dashboard requests")); return; }
    const timer = setTimeout(() => settleRequest(id, (p) => p.reject(new Error("dashboard request timed out"))), 60_000);
    // Something to show does not wait for a server that is away (there may be a copy here); something to do waits for it a little longer.
    setTimeout(() => { if (pendingRequests.get(id)?.sent === false) settleRequest(id, (p) => p.reject(new ServerAway())); }, method !== "GET" ? 20_000 : away ? 1500 : 6000);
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
