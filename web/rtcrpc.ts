import { initiateKeyExchange, isPqAnswer, isPqEnvelope, type PqAnswer, type PqOffer, type PqSession } from "../shared/pqc.ts";
import { validDataChannelSdp } from "../shared/protocol.ts";
import { RPC_DEFAULT_TIMEOUT_MS, RPC_TIMEOUT_MS } from "../shared/rpc.ts";
import { PING, PONG, RPC_CHANNEL, RTC_LIMITS, Reassembler, toFrames, type RtcIceServer, type RtcReply } from "../shared/rtcrpc.ts";
import { VIDEO_STUN } from "../shared/video.ts";
import { makeShellOffer } from "./shellrtc.ts";

/**
 * The tab's direct, end-to-end encrypted channel to each device (shared/rtcrpc.ts). Built for flaky networks:
 *   - a channel is opened on first use and kept alive with pings; one that stops answering is dropped and opened again;
 *   - failed attempts back off (0.5 s doubling to 30 s, with jitter), and coming back online or to the tab retries at once;
 *   - every request has an id the device remembers, so a request cut off by a dropped connection is sent again on the next channel and
 *     gets its original answer: nothing runs twice, nothing is lost.
 */
type Signal = (deviceId: string, params: { sdp: string; offer: PqOffer; client: string; ice: RtcIceServer[] }) => Promise<unknown>;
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

type Pending = { resolve: (r: RtcReply) => void; reject: (e: Error) => void };
class Channel {
  open = false;
  closed = false;
  private asm = new Reassembler();
  private frame = 0;
  private tx: Promise<void> = Promise.resolve();
  private rx: Promise<void> = Promise.resolve();
  private pending = new Map<string, Pending>();
  private lastPong = Date.now();
  private pinger: ReturnType<typeof setInterval> | undefined;
  /** How packets travel: straight between the two devices, or through a TURN relay. Unknown until the connection settles. */
  route: "direct" | "relay" | undefined;
  constructor(readonly deviceId: string, readonly pc: RTCPeerConnection, readonly dc: RTCDataChannel, readonly sess: PqSession, private onLost: (c: Channel) => void) {
    dc.onmessage = (ev) => {
      const text = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
      this.lastPong = Date.now();
      if (text === PONG) return;
      const whole = this.asm.add(text);
      if (whole === "bad") return this.lose();
      if (whole === null) return;
      this.rx = this.rx.then(async () => {
        const env = JSON.parse(whole);
        if (!isPqEnvelope(env, RTC_LIMITS.doneChars * 4)) throw new Error("bad frame");
        const reply = await this.sess.decrypt<RtcReply>("s", env);
        const push = reply?.id === "" ? reply.result as { terminal?: unknown; inbox?: boolean } : undefined;
        if (push?.inbox) window.dispatchEvent(new Event("doroko:inbox"));
        if (push?.terminal) {
          deps?.onTerminal(this.deviceId, push.terminal);
          return;
        }
        const ev = reply?.id === "" ? (reply.result as { ev?: { ws?: unknown; kind?: unknown } } | undefined)?.ev : undefined;
        if (ev && typeof ev.ws === "string" && typeof ev.kind === "string") { deps?.onChange(this.deviceId, ev.ws, ev.kind); return; }
        const p = reply && typeof reply.id === "string" ? this.pending.get(reply.id) : undefined;
        if (p) { this.pending.delete(reply.id); p.resolve(reply); }
      }).catch(() => this.lose());
    };
    dc.onclose = () => this.lose();
    dc.onerror = () => this.lose();
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") this.lose(); };
  }
  start() {
    this.open = true; this.lastPong = Date.now();
    this.pinger = setInterval(() => this.ping(), RTC_LIMITS.pingMs);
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
  /** Send a ping; a channel whose pings stopped coming back is dropped (and opened again by the next request). */
  ping() {
    if (!this.open) return;
    if (Date.now() - this.lastPong > RTC_LIMITS.deadMs) return this.lose();
    try { this.dc.send(PING); } catch { this.lose(); }
  }
  lose() {
    if (this.closed) return;
    this.closed = true; this.open = false;
    clearInterval(this.pinger);
    for (const p of this.pending.values()) p.reject(new Lost("connection lost"));
    this.pending.clear();
    try { this.dc.close(); } catch {}
    try { this.pc.close(); } catch {}
    this.onLost(this);
    changed();
  }
  request(id: string, method: string, params: unknown): Promise<RtcReply> {
    if (!this.open) return Promise.reject(new Lost("not connected"));
    return new Promise<RtcReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.tx = this.tx.then(async () => {
        if (this.closed) return;
        const env = await this.sess.encrypt("c", { id, method, params });
        for (const f of toFrames(JSON.stringify(env), this.frame++)) {
          while (this.dc.bufferedAmount > 4 * 1024 * 1024 && !this.closed) await sleep(20); // a big upload waits for the network
          if (this.closed) return;
          this.dc.send(f);
        }
      }).catch(() => this.lose());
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
  dc.binaryType = "arraybuffer";
  try {
    const sdp = await makeShellOffer(pc);
    const kx = initiateKeyExchange();
    let res: any;
    try { res = await (pairingSignal ?? deps.signal)(deviceId, { sdp, offer: kx.offer, client: pairingSignal ? rid() : CLIENT, ice }); }
    catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (/invalid request|unknown method|invalid rpc/i.test(m)) { l.unsupported = true; throw new RtcUnsupported("This device's daemon is too old for direct connections: update Doroko on it."); }
      throw e;
    }
    if (!res || !validDataChannelSdp(res.sdp) || !isPqAnswer(res.answer)) throw new Error("the device sent an invalid direct connection answer");
    const sess = await kx.finish(res.answer as PqAnswer);
    const ch = new Channel(deviceId, pc, dc, sess, (c) => { if (l.ch === c) { l.ch = undefined; deps?.onTerminal(deviceId); } if (!pairingSignal && watching.get(deviceId)?.length) setTimeout(() => void syncWatch(deviceId), 1000); });
    await pc.setRemoteDescription({ type: "answer", sdp: res.sdp });
    await new Promise<void>((resolve, reject) => {
      if (dc.readyState === "open") return resolve();
      const t = setTimeout(() => reject(new Error(ice.length
        ? "Could not reach the device directly or through the relay."
        : "Could not reach the device directly. Both networks may block peer-to-peer connections; the server's admin can configure a TURN relay.")), RTC_LIMITS.connectMs);
      dc.onopen = () => { clearTimeout(t); resolve(); };
      const prevClose = dc.onclose;
      dc.onclose = (ev) => { clearTimeout(t); reject(new Error("the direct connection closed while opening")); prevClose?.call(dc, ev); };
    });
    dc.onclose = () => ch.lose(); // the opening handler is done with
    ch.start();
    return ch;
  } catch (e) {
    try { dc.close(); } catch {}
    try { pc.close(); } catch {}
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
