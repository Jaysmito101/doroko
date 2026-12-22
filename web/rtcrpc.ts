import { isPqAnswer, type PqAnswer, type PqOffer } from "../shared/pqc.ts";
import { validDataChannelSdp } from "../shared/protocol.ts";
import { RPC_DEFAULT_TIMEOUT_MS, RPC_TIMEOUT_MS } from "../shared/rpc.ts";
import { RPC_CHANNEL, RTC_LIMITS, SEND_HIGH, SEND_LOW, type RtcIceServer, type RtcReply } from "../shared/rtcrpc.ts";
import { VIDEO_STUN } from "../shared/video.ts";
import { createCore, type CoreIn, type CoreOut } from "./rtccore.ts";
import { makeShellOffer } from "./shellrtc.ts";

/**
 * The tab's direct, end-to-end encrypted channel to each device (shared/rtcrpc.ts). Built for flaky networks:
 *   - a channel is opened on first use and kept alive with pings; one that stops answering is dropped and opened again;
 *   - failed attempts back off (0.5 s doubling to 30 s, with jitter), and coming back online or to the tab retries at once;
 *   - every request has an id the device remembers, so a request cut off by a dropped connection is sent again on the next channel and
 *     gets its original answer: nothing runs twice, nothing is lost.
 * The channel's keys, encryption, compression, framing, send scheduling and pings run in a Web Worker (web/rtccore.ts), so switching
 * tabs or a busy page does not stall them; this file keeps the RTCPeerConnection (pages only) and moves frames between the two.
 */
type Signal = (deviceId: string, params: { sdp: string; offer: PqOffer; client: string; ice: RtcIceServer[]; wire?: number }) => Promise<unknown>;
type Deps = {
  signal: Signal; ice: () => Promise<RtcIceServer[]>;
  /** A change in a workspace this tab watches, pushed by the device on its channel (the server takes no part). */
  onTerminal: (dev: string, event?: unknown) => void;
  onChange: (deviceId: string, ws: string, kind: string) => void;
};
let deps: Deps | null = null;
export const configureRtc = (d: Deps) => { deps = d; };

/** The device's daemon predates direct channels (the caller may use the older relayed path to reach it, e.g. to update it). */
export class RtcUnsupported extends Error {}
/** The connection dropped while waiting for an answer: safe to send again (see the ids above). */
class Lost extends Error {}

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const rid = () => b64url(crypto.getRandomValues(new Uint8Array(16)));
const CLIENT = rid(); // this tab, for the device's resend memory
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());
/** Subscribe to connection changes (opened, lost, route found); returns the unsubscribe. */
export const onRtcChange = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };

// ---------------- the channel core: in a worker when possible ----------------
/** Set by scripts/build-web.ts to the worker bundle's address. */
declare const DOROKO_RTC_WORKER: string | undefined;
type Host = { post(m: CoreIn, transfer?: Transferable[]): void };
const cores = new Map<number, (m: CoreOut) => void>();
const fromCore = (m: CoreOut) => cores.get(m.ch)?.(m);
/** The core on this thread: a fallback where a worker cannot start (same messages, so nothing else changes). */
function localCore(): Host {
  const handle = createCore((m) => queueMicrotask(() => fromCore(m)));
  return { post: (m) => handle(m) };
}
function startCore(): Host {
  const url = typeof DOROKO_RTC_WORKER === "string" ? DOROKO_RTC_WORKER : undefined;
  if (url && typeof Worker !== "undefined") {
    try {
      const w = new Worker(url, { name: "doroko-rtc" });
      let alive = false;
      w.onmessage = (e: MessageEvent<CoreOut>) => { alive = true; fromCore(e.data); };
      w.onerror = (e) => {
        if (alive) return; // an error inside a working core: the channel it hit reports itself lost
        e.preventDefault();
        w.terminate();
        core = localCore(); // the worker could not load: run here instead; channels that were starting fail and are retried
        for (const ch of [...cores.keys()]) fromCore({ t: "lost", ch, why: "the connection worker did not start" });
      };
      return { post: (m, transfer) => w.postMessage(m, transfer ?? []) };
    } catch { /* fall through */ }
  }
  return localCore();
}
let core: Host = startCore();
let nextCh = 1;

type Pending = { resolve: (r: RtcReply) => void; reject: (e: Error) => void };
class Channel {
  open = false;
  closed = false;
  readonly ch = nextCh++;
  private pending = new Map<string, Pending>();
  private lastBatch = 0;
  private waiter: { t: "offer" | "ready"; resolve: (m: CoreOut) => void; reject: (e: Error) => void } | undefined;
  /** How packets travel: straight between the two devices, or through a TURN relay. Unknown until the connection settles. */
  route: "direct" | "relay" | undefined;
  constructor(readonly deviceId: string, readonly pc: RTCPeerConnection, readonly dc: RTCDataChannel, private onLost: (c: Channel) => void) {
    cores.set(this.ch, (m) => this.fromCore(m));
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = SEND_LOW;
    dc.onbufferedamountlow = () => this.room();
    dc.onmessage = (ev) => {
      const data = ev.data as string | ArrayBuffer;
      core.post({ t: "rx", ch: this.ch, data }, typeof data === "string" ? [] : [data]);
    };
    dc.onerror = () => this.lose();
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") this.lose(); };
  }
  private fromCore(m: CoreOut) {
    switch (m.t) {
      case "offer": case "ready":
        if (this.waiter?.t === m.t) { const w = this.waiter; this.waiter = undefined; w.resolve(m); }
        return;
      case "tx":
        if (this.closed) return;
        try { for (const f of m.frames) this.dc.send(f as string & ArrayBuffer); } catch { return this.lose(); }
        this.lastBatch = m.batch;
        return this.room();
      case "reply": {
        const p = this.pending.get(m.reply.id);
        if (p) { this.pending.delete(m.reply.id); p.resolve(m.reply); }
        return;
      }
      case "push": return this.push(m.push);
      case "lost":
        if (this.waiter) { const w = this.waiter; this.waiter = undefined; w.reject(new Error(m.why)); }
        return this.lose();
    }
  }
  private push(result: unknown) {
    const push = result as { terminal?: unknown; inbox?: boolean; ev?: { ws?: unknown; kind?: unknown } } | undefined;
    if (push?.inbox) window.dispatchEvent(new Event("doroko:inbox"));
    if (push?.terminal) { deps?.onTerminal(this.deviceId, push.terminal); return; }
    const ev = push?.ev;
    if (ev && typeof ev.ws === "string" && typeof ev.kind === "string") deps?.onChange(this.deviceId, ev.ws, ev.kind);
  }
  private wait<T extends "offer" | "ready">(t: T, send: CoreIn): Promise<Extract<CoreOut, { t: T }>> {
    return new Promise((resolve, reject) => {
      this.waiter = { t, resolve: resolve as (m: CoreOut) => void, reject };
      core.post(send);
    });
  }
  /** A fresh key exchange offer (the keys stay in the core), and the newest wire format the core speaks. */
  keyExchange() { return this.wait("offer", { t: "kx", ch: this.ch }); }
  startSession(answer: PqAnswer, wire: number) { return this.wait("ready", { t: "start", ch: this.ch, answer, wire }).then(() => {}); }
  /** Tell the core how much more the DataChannel takes now. */
  private room() {
    if (this.closed) return;
    core.post({ t: "room", ch: this.ch, batch: this.lastBatch, bytes: Math.max(0, SEND_HIGH - this.dc.bufferedAmount) });
  }
  start() {
    this.open = true;
    this.dc.onclose = () => this.lose();
    core.post({ t: "open", ch: this.ch, bytes: Math.max(0, SEND_HIGH - this.dc.bufferedAmount) });
    void this.probe();
  }
  /** Reads the selected ICE candidate pair: any relay candidate means the traffic goes through the TURN server. */
  async probe() {
    try {
      const stats = await this.pc.getStats();
      let pair: any;
      stats.forEach((r: any) => { if (r.type === "transport" && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId); });
      if (!pair) stats.forEach((r: any) => { if (r.type === "candidate-pair" && (r.selected || (r.nominated && r.state === "succeeded"))) pair = r; });
      const type = (id: string) => (stats.get(id) as any)?.candidateType;
      if (pair) this.route = type(pair.localCandidateId) === "relay" || type(pair.remoteCandidateId) === "relay" ? "relay" : "direct";
    } catch {}
    changed();
  }
  /** Check now that the channel is alive (the core also pings on its own timer); one whose pings stopped coming back is dropped. */
  ping() { if (this.open) core.post({ t: "ping", ch: this.ch }); }
  /** Close without telling anyone (a channel that never finished opening). */
  dispose() {
    if (this.closed) return;
    this.closed = true; this.open = false;
    core.post({ t: "close", ch: this.ch });
    cores.delete(this.ch);
    try { this.dc.close(); } catch {}
    try { this.pc.close(); } catch {}
  }
  lose() {
    if (this.closed) return;
    const wasOpen = this.open;
    this.dispose();
    for (const p of this.pending.values()) p.reject(new Lost("connection lost"));
    this.pending.clear();
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w.reject(new Error("the direct connection closed while opening")); }
    if (wasOpen) { this.onLost(this); changed(); }
  }
  request(id: string, method: string, params: unknown): Promise<RtcReply> {
    if (!this.open) return Promise.reject(new Lost("not connected"));
    return new Promise<RtcReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { core.post({ t: "req", ch: this.ch, id, method, params }); }
      catch { // something the worker cannot be handed as it is: send what JSON would have sent anyway
        try { core.post({ t: "req", ch: this.ch, id, method, params: JSON.parse(JSON.stringify(params ?? null)) }); }
        catch (e) { this.pending.delete(id); reject(e instanceof Error ? e : new Error(String(e))); }
      }
    });
  }
  forget(id: string) { this.pending.delete(id); }
}

type Link = { ch?: Channel; connecting?: Promise<Channel>; failures: number; nextTry: number; unsupported?: boolean; lastError?: string };
const links = new Map<string, Link>();
const link = (deviceId: string) => { let l = links.get(deviceId); if (!l) { l = { failures: 0, nextTry: 0 }; links.set(deviceId, l); } return l; };

let iceCache: { at: number; servers: RtcIceServer[] } | undefined;
async function iceServers(): Promise<RtcIceServer[]> {
  if (iceCache && Date.now() - iceCache.at < 10 * 60_000) return iceCache.servers;
  try { iceCache = { at: Date.now(), servers: await deps!.ice() }; } catch { iceCache = { at: Date.now() - 9 * 60_000, servers: [] }; }
  return iceCache.servers;
}

async function connect(deviceId: string, l: Link, pairingSignal?: Signal): Promise<Channel> {
  if (!deps) throw new Error("direct connections are not set up");
  if (typeof RTCPeerConnection === "undefined") throw new Error("This browser does not support WebRTC, which Doroko needs to reach devices.");
  const ice = await iceServers();
  const pc = new RTCPeerConnection({ iceServers: [{ urls: VIDEO_STUN }, ...ice] });
  const dc = pc.createDataChannel(RPC_CHANNEL, { ordered: true });
  const ch = new Channel(deviceId, pc, dc, (c) => { if (l.ch === c) { l.ch = undefined; deps?.onTerminal(deviceId); } if (!pairingSignal && watching.get(deviceId)?.length) setTimeout(() => void syncWatch(deviceId), 1000); });
  try {
    const sdp = await makeShellOffer(pc);
    const kx = await ch.keyExchange();
    let res: any;
    try { res = await (pairingSignal ?? deps.signal)(deviceId, { sdp, offer: kx.offer, client: pairingSignal ? rid() : CLIENT, ice, ...(kx.wire > 1 ? { wire: kx.wire } : {}) }); }
    catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (/invalid request|unknown method|invalid rpc/i.test(m)) { l.unsupported = true; throw new RtcUnsupported("This device's daemon is too old for direct connections: update Doroko on it."); }
      throw e;
    }
    if (!res || !validDataChannelSdp(res.sdp) || !isPqAnswer(res.answer)) throw new Error("the device sent an invalid direct connection answer");
    await ch.startSession(res.answer as PqAnswer, typeof res.wire === "number" ? res.wire : 1);
    await pc.setRemoteDescription({ type: "answer", sdp: res.sdp });
    await new Promise<void>((resolve, reject) => {
      if (dc.readyState === "open") return resolve();
      const t = setTimeout(() => reject(new Error(ice.length
        ? "Could not reach the device directly or through the relay."
        : "Could not reach the device directly. Both networks may block peer-to-peer connections; the server's admin can configure a TURN relay.")), RTC_LIMITS.connectMs);
      dc.onopen = () => { clearTimeout(t); resolve(); };
      dc.onclose = () => { clearTimeout(t); reject(new Error("the direct connection closed while opening")); };
    });
    if (ch.closed) throw new Error("the direct connection closed while opening");
    ch.start();
    return ch;
  } catch (e) {
    ch.dispose();
    throw e;
  }
}

/** One account RPC on a separate peer connection, closed when the reply arrives. */
export async function rtcPairRequest<T>(deviceId: string, signal: Signal, method: "account.status" | "account.pin", params: unknown): Promise<T> {
  const ch = await connect(deviceId, { failures: 0, nextTry: 0 }, signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([
      ch.request(rid(), method, params),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Device authorization request timed out.")), RPC_DEFAULT_TIMEOUT_MS); }),
    ]);
    if (!reply.ok) throw new Error(reply.error ?? "Device authorization failed.");
    return reply.result as T;
  } finally {
    clearTimeout(timer);
    ch.lose();
  }
}

/** An open channel to the device: the current one, one being opened, or a new one (after any backoff from recent failures). */
async function channel(deviceId: string): Promise<Channel> {
  const l = link(deviceId);
  if (l.unsupported) throw new RtcUnsupported("This device's daemon is too old for direct connections: update Doroko on it.");
  if (l.ch?.open) return l.ch;
  if (l.connecting) return l.connecting;
  const wait = l.nextTry - Date.now();
  if (wait > 0) await sleep(wait);
  if (l.ch?.open) return l.ch;
  if (l.connecting) return l.connecting;
  l.connecting = connect(deviceId, l).then((ch) => {
    l.ch = ch; l.failures = 0; l.nextTry = 0; l.lastError = undefined;
    if (watching.has(deviceId)) queueMicrotask(() => void syncWatch(deviceId)); // a new channel: tell the device again what this tab watches
    return ch;
  }, (e) => {
    if (!(e instanceof RtcUnsupported)) {
      l.failures++;
      l.nextTry = Date.now() + Math.min(30_000, 500 * 2 ** Math.min(l.failures - 1, 6)) * (0.75 + Math.random() * 0.5);
      l.lastError = e instanceof Error ? e.message : String(e);
    }
    throw e;
  }).finally(() => { l.connecting = undefined; });
  return l.connecting;
}

const ATTEMPTS = 4;
/** Run a device request over the direct channel, reconnecting and resending (same id) when the connection drops. */
// ---------------- what this tab watches, per device ----------------
const watching = new Map<string, string[]>();
async function syncWatch(deviceId: string) {
  const list = watching.get(deviceId) ?? [];
  try { await rtcRequest(deviceId, "watch.set", { ws: list }); }
  catch { /* unreachable for now: sent again when its channel opens */ }
  if (!list.length) watching.delete(deviceId);
}
/** Watch these workspaces on that device (an empty list stops). Kept across reconnects. */
export function setWatch(deviceId: string, ws: string[]) {
  const prev = watching.get(deviceId)?.join(",") ?? "";
  if (prev === ws.join(",") && (ws.length || !watching.has(deviceId))) return;
  watching.set(deviceId, ws);
  void syncWatch(deviceId);
}

export async function rtcRequest<T>(deviceId: string, method: string, params: unknown): Promise<T> {
  const id = rid();
  const timeout = (RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS) + 5_000;
  const deadline = Date.now() + timeout + RTC_LIMITS.connectMs * 2;
  let last: unknown;
  for (let attempt = 0; attempt < ATTEMPTS && Date.now() < deadline; attempt++) {
    let ch: Channel;
    try { ch = await channel(deviceId); }
    catch (e) {
      if (e instanceof RtcUnsupported) throw e;
      last = e;
      continue; // the next attempt waits out the backoff
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        ch.request(id, method, params),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("device request timed out")), timeout); }),
      ]);
      if (reply.ok) return reply.result as T;
      throw new Error(reply.error ?? "device error");
    } catch (e) {
      ch.forget(id);
      if (method === "terminal.signal" || !(e instanceof Lost)) throw e;
      last = e; // dropped mid-request: the device remembers it, so sending it again is safe
    } finally { clearTimeout(timer); }
  }
  throw last instanceof Error ? new Error(`${last.message} (the device could not be reached; retrying shortly)`) : new Error("the device could not be reached");
}

export const rtcUnsupported = (deviceId: string) => !!links.get(deviceId)?.unsupported;
/** What the last failed attempt said, for status displays. */
export const rtcStatus = (deviceId: string) => { const l = links.get(deviceId); return { open: !!l?.ch?.open, error: l?.lastError }; };
/** "direct", "relay" (through the TURN server), or undefined while there is no open channel to the device. */
export const browserRoutes = () => [...links.keys()].flatMap(dev => {
  const kind = rtcRoute(dev);
  return kind ? [{ dev, kind }] : [];
});
export const rtcRoute = (deviceId: string) => { const c = links.get(deviceId)?.ch; return c?.open ? c.route ?? "connecting" : undefined; };

/** Network back, or the tab visible again: retry at once instead of waiting out the backoff, and check open channels are still alive. */
function wake() {
  if (typeof document !== "undefined" && document.hidden) return;
  for (const l of links.values()) { l.nextTry = 0; l.failures = Math.min(l.failures, 1); l.ch?.ping(); }
}
if (typeof addEventListener === "function") {
  addEventListener("online", wake);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", wake);
}

/** Sign-out: every channel closes. */
export function closeAllChannels() {
  for (const l of links.values()) { l.ch?.lose(); l.ch = undefined; }
  links.clear(); iceCache = undefined;
}
if (typeof addEventListener === "function") addEventListener("doroko:unauth", closeAllChannels);
