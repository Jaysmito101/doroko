import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { randomBytes } from "node:crypto";
import { deflateRaw, inflateRaw } from "node:zlib";
import { acceptKeyExchange, isPqEnvelope, type PqAnswer, type PqOffer, type PqSession } from "../shared/pqc.ts";
import * as terminal from "./terminal.ts";
import { parseServerMsg, validDataChannelSdp } from "../shared/protocol.ts";
import type { RpcResponse } from "../shared/rpc.ts";
import {
  BinReassembler, PING, PONG, RPC_CHANNEL, RTC_ID, RTC_LIMITS, RTC_REPLAY_WIDE, RTC_WIRE, Reassembler, SEND_HIGH, SEND_LOW, SendQueue,
  mayCompress, maxLagFor, packPlain, toBinFrames, toFrames, unpackPlain, type Codec, type RtcIceServer, type RtcReply,
} from "../shared/rtcrpc.ts";
import type { Logger } from "./log.ts";
import { iceServers, setLocalAndGather } from "./shellrtc.ts";
import type { RelayPipe } from "../shared/relay.ts";
import { setWatched } from "./watch.ts";
import * as presence from "./presence.ts";

/**
 * The device's end of the dashboard's direct request channel (see shared/rtcrpc.ts). One channel per tab connection; requests are
 * decrypted with the channel's own PqSession and run like any dashboard request; replies go back the same way.
 */
type Exec = (method: string, params: unknown) => Promise<RpcResponse>;
/** What a channel's frames travel on: a WebRTC DataChannel, or the server's relay when no path for one exists. */
type Line = { ready(): boolean; buffered(): number; send(f: string | Buffer): void; close(): void };
type Conn = {
  id: string; client: string; pc?: RTCPeerConnection; ch?: Line; away?: boolean; sess: PqSession; exec: Exec; pairingOnly: boolean;
  at: number; born: number; inflight: number; frame: number; rx: Promise<void>; asm: Reassembler; bin: BinReassembler; closed: boolean;
  /** 1: text frames; 2: binary, compressed frames (shared/rtcrpc.ts). */
  wire: 1 | 2;
  /** Sealed replies waiting for room in the channel; small ones go before big ones. */
  q: SendQueue;
  /** Workspaces this tab watches: their changes are pushed to it on this channel (never through the server). */
  sessions: Set<string>; logger: Logger;
  watch: Set<string>;
};
const WS_ID = /^[A-Za-z0-9_-]{1,64}$/, MAX_WATCH = 20;
const tellAll = (result: Record<string, true>) => { for (const c of conns.values()) if (!c.pairingOnly) send(c, { id: "", ok: true, result }); };
export const inboxChanged = () => tellAll({ inbox: true });
/** A `doroko update` in a terminal started or stopped waiting for approval. */
export const updateRequestChanged = () => tellAll({ update: true });

/** Tell each tab only about the workspaces it watches. */
function rewatch() {
  const all = new Set<string>();
  for (const c of conns.values()) for (const w of c.watch) all.add(w);
  setWatched([...all], (ws, ev) => { for (const c of conns.values()) if (c.watch.has(ws)) send(c, { id: "", ok: true, result: { ev: { ws, kind: ev } } }); });
}
const conns = new Map<string, Conn>();

/** The devices this one can reach now: a tab goes to them through here when the server is away or does not know better. */
let reach: () => string[] = () => [];
export const setReach = (f: () => string[]) => { reach = f; };
const tellReach = (c: Conn) => { if (!c.pairingOnly) send(c, { id: "", ok: true, result: { reach: reach() } }); };
let reachSaid = "", reachTimer: ReturnType<typeof setTimeout> | undefined;
export function reachChanged() {
  reachTimer ??= setTimeout(() => {
    reachTimer = undefined;
    const now = reach().sort().join();
    if (now === reachSaid) return;
    reachSaid = now;
    for (const c of conns.values()) tellReach(c);
  }, 150);
}
/** A tab that went quiet (a phone in a pocket) is not someone looking, though its channel is kept for when it comes back. */
const AWAY_MS = 45_000;
const here = (c: Conn) => { c.at = Date.now(); if (c.away) { c.away = false; if (!c.pairingOnly) presence.arrived(); } };
const MAX_LIFE_MS = 12 * 3600_000;

// Results kept for resends, per client: a request that comes again (same client and id) gets the same answer, never a second run.
const done = new Map<string, { at: number; chars: number; res: RpcResponse }>();
const running = new Map<string, Promise<RpcResponse>>();
let doneChars = 0;
function remember(key: string, res: RpcResponse) {
  let chars = 0;
  try { chars = JSON.stringify(res).length; } catch { return; }
  if (chars > RTC_LIMITS.doneChars / 4) return; // too big to keep: a resend of it runs again only if it is safe to (the tab decides)
  done.set(key, { at: Date.now(), chars, res }); doneChars += chars;
  const now = Date.now();
  for (const [k, v] of done) {
    if (done.size <= RTC_LIMITS.doneCount && doneChars <= RTC_LIMITS.doneChars && now - v.at <= RTC_LIMITS.doneMs) break;
    done.delete(k); doneChars -= v.chars;
  }
}

function close(c: Conn) {
  if (c.closed) return;
  c.closed = true;
  for (const session of c.sessions) terminal.handleMessage(c.logger, { t: "terminal", session, action: "close" }, () => {});
  c.sessions.clear();
  if (conns.delete(c.id) && !c.pairingOnly && !c.away) presence.gone();
  if (c.watch.size) rewatch();
  try { c.ch?.close(); } catch {}
  try { c.pc?.close(); } catch {}
}

let sweeper: ReturnType<typeof setInterval> | undefined;
function sweep() {
  const now = Date.now();
  for (const c of [...conns.values()]) {
    if (now - c.at > RTC_LIMITS.idleMs || now - c.born > MAX_LIFE_MS) close(c);
    else if (!c.away && now - c.at > AWAY_MS) { c.away = true; if (!c.pairingOnly) presence.gone(); }
  }
  if (!conns.size && sweeper) { clearInterval(sweeper); sweeper = undefined; }
}

const codec: Codec = {
  deflate: (b) => new Promise((res, rej) => deflateRaw(b, { level: b.length > 1 << 20 ? 1 : 6 }, (e, out) => e ? rej(e) : res(new Uint8Array(out.buffer, out.byteOffset, out.byteLength) as Uint8Array<ArrayBuffer>))),
  inflate: (b, max) => new Promise((res, rej) => inflateRaw(b, { maxOutputLength: max }, (e, out) => e ? rej(e) : res(new Uint8Array(out.buffer, out.byteOffset, out.byteLength) as Uint8Array<ArrayBuffer>))),
};

/**
 * Queue one reply (or push) for the tab. Its sequence number is taken now, so messages keep their order within a lane; sealing
 * (and compressing) runs in the background, and `pump` hands frames to the channel only while it has room.
 * `method` is the request this answers (pushes have none): it decides whether the reply may be compressed.
 */
function send(c: Conn, reply: RtcReply, method?: string) {
  if (c.closed) return;
  const seq = c.sess.reserve("s");
  const held = c.q.hold(seq, reply.id ? `r:${reply.id}` : "push"); // pushes (terminal output, changes) keep their order
  void (async () => {
    if (c.wire === 2) {
      const pt = await packPlain(JSON.stringify(reply), codec, mayCompress(method));
      c.q.fill(held, toBinFrames(await c.sess.sealAt("s", seq, pt), c.frame++));
    } else {
      c.q.fill(held, toFrames(JSON.stringify(await c.sess.encryptAt("s", seq, reply)), c.frame++));
    }
    pump(c);
  })().catch(() => { c.q.drop(held); close(c); });
}

function pump(c: Conn) {
  const ch = c.ch;
  if (c.closed || !ch?.ready()) return;
  try {
    for (;;) {
      const f = c.q.next(ch.buffered() < SEND_HIGH); // pongs go even when the channel is full
      if (f === undefined) break;
      ch.send(typeof f === "string" ? f : Buffer.from(f.buffer, f.byteOffset, f.byteLength));
    }
  } catch { close(c); }
}

/** One whole incoming message: decrypted (and on wire 2 decompressed), then run. */
async function receive(c: Conn, whole: string | Uint8Array) {
  let req: { id?: unknown; method?: unknown; params?: unknown };
  try {
    if (typeof whole === "string") {
      const env: unknown = JSON.parse(whole);
      if (!isPqEnvelope(env, RTC_LIMITS.doneChars * 4)) return close(c);
      req = await c.sess.decrypt("c", env);
    } else {
      req = JSON.parse(await unpackPlain(await c.sess.open("c", whole), codec));
    }
  } catch { return close(c); } // not from the tab this channel was opened with
  return handle(c, req);
}

function handle(c: Conn, req: { id?: unknown; method?: unknown; params?: unknown }) {
  if (!req || typeof req.id !== "string" || !RTC_ID.test(req.id) || typeof req.method !== "string" || req.method.length > 64) return close(c);
  const id = req.id, method = req.method, key = `${c.pairingOnly ? "pair:" : ""}${c.client}:${id}`;
  if (c.pairingOnly && req.method !== "account.status" && req.method !== "account.pin") {
    return send(c, { id, ok: false, error: "only device authorization is available on this connection" });
  }
  if (req.method === "terminal.signal") {
    const m = parseServerMsg(JSON.stringify(req.params));
    if (m?.t !== "terminal" || !["open", "close", "e2e"].includes(m.action))
      return send(c, { id, ok: false, error: "Invalid session message" });
    const session = m.session;
    if (m.action === "open") {
      if (c.sessions.size >= 8 || [...conns.values()].some(peer => peer.sessions.has(session)))
        return send(c, { id, ok: false, error: "Session unavailable" });
      c.sessions.add(session);
    } else if (!c.sessions.has(session)) return send(c, { id, ok: false, error: "Session ended" });
    terminal.handleMessage(c.logger, m, event => {
      if (!c.sessions.has(session)) {
        if (event.event === "ready") terminal.handleMessage(c.logger, { t: "terminal", session, action: "close" }, () => {});
        return;
      }
      if (event.event === "exit" || event.event === "error") c.sessions.delete(session);
      send(c, { id: "", ok: true, result: { terminal: event } });
    });
    if (m.action === "close") c.sessions.delete(session);
    return send(c, { id, ok: true, result: {} });
  }
  if (req.method === "watch.set") { // this tab's open workspaces: their changes come back on this channel
    const list = Array.isArray((req.params as { ws?: unknown })?.ws) ? ((req.params as { ws: unknown[] }).ws).filter((w): w is string => typeof w === "string" && WS_ID.test(w)).slice(0, MAX_WATCH) : [];
    c.watch = new Set(list); rewatch();
    return send(c, { id, ok: true, result: { watching: list.length } });
  }
  const kept = done.get(key);
  if (kept) return send(c, { id, ...kept.res }, method);
  const pending = running.get(key);
  if (pending) { void pending.then((res) => send(c, { id, ...res }, method)); return; } // resent while still running: answered when it ends
  if (c.inflight >= RTC_LIMITS.inflight) return send(c, { id, ok: false, error: "device busy" });
  c.inflight++;
  const run = c.exec(req.method, req.params).catch((e): RpcResponse => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
  running.set(key, run);
  void run.then((res) => { // not awaited: the next request is decrypted and started while this one runs
    running.delete(key); c.inflight--;
    if (res.ok || res.error !== "device busy") remember(key, res); // "device busy" ran nothing: asking again must try again
    send(c, { id, ...res }, method);
  });
}

function attach(logger: Logger, c: Conn, ch: RTCDataChannel) {
  if (c.closed || ch.label !== RPC_CHANNEL || c.ch) { try { ch.close(); } catch {} return; }
  c.ch = { ready: () => ch.readyState === "open", buffered: () => ch.bufferedAmount, send: (f) => ch.send(f), close: () => ch.close() };
  ch.stateChange.subscribe((state) => { if (state === "closed") close(c); else if (state === "open") pump(c); });
  ch.bufferedAmountLowThreshold = SEND_LOW;
  ch.bufferedAmountLow.subscribe(() => pump(c));
  ch.onMessage.subscribe((raw) => heard(c, raw as string | Uint8Array));
  tellReach(c);
  pump(c); // anything queued before the channel arrived (pushes)
}
/** The same channel through the server's relay (shared/relay.ts). The tab speaks first: only then does the server know where answers go. */
function attachRelay(c: Conn, pipe: RelayPipe) {
  let spoke = false;
  c.ch = { ready: () => pipe.open && spoke, buffered: () => pipe.bufferedAmount, send: (f) => pipe.send(f), close: () => pipe.close() };
  pipe.onclose = () => close(c);
  pipe.onroom = () => pump(c);
  pipe.onmessage = (raw) => { spoke = true; heard(c, raw); };
  tellReach(c);
}
function heard(c: Conn, raw: string | Uint8Array) {
  {
    if (c.closed) return;
    here(c);
    let whole: string | Uint8Array | null | "bad";
    if (typeof raw === "string") {
      if (raw === PING) { c.q.ping(PONG); return pump(c); }
      whole = c.wire === 1 ? c.asm.add(raw) : "bad";
    } else {
      const b = raw as Uint8Array;
      whole = c.wire === 2 ? c.bin.add(b) : c.asm.add(Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8"));
    }
    if (whole === "bad") return close(c);
    if (whole === null) return;
    const msg = whole;
    c.rx = c.rx.then(() => receive(c, msg)).catch(() => close(c)); // decrypted in arrival order; requests then run side by side
  }
}

/**
 * Answer a tab's `rtc.open`. Called only from inside an authenticated device E2E session (daemon/rpc.ts), so the offer and the key
 * exchange come from the verified tab, never from the server.
 */
export async function open(logger: Logger, a: { sdp?: string; relay?: string; offer: PqOffer; client: string; ice: RtcIceServer[]; wire?: number }, exec: Exec, pairingOnly: boolean, relayed?: (ch: string) => RelayPipe): Promise<{ sdp?: string; answer: PqAnswer; wire?: number }> {
  if ((a.relay ? !relayed : !validDataChannelSdp(a.sdp)) || !RTC_ID.test(a.client)) throw new Error("invalid direct connection offer");
  while (conns.size >= RTC_LIMITS.channels) { const oldest = [...conns.values()].sort((x, y) => x.at - y.at)[0]; if (!oldest) break; close(oldest); }
  const { answer, session } = await acceptKeyExchange(a.offer);
  const wire = (a.wire ?? 1) >= RTC_WIRE ? 2 : 1; // the newest format both ends speak
  if (wire === 2) session.widenReplayWindow(RTC_REPLAY_WIDE);
  const servers = [...iceServers(), ...a.ice.filter((s) => s.urls.startsWith("turn"))];
  const pc = a.relay ? undefined : new RTCPeerConnection({ iceServers: servers as any });
  const now = Date.now();
  const c: Conn = { id: randomBytes(8).toString("hex"), client: a.client, pc, sess: session, exec, pairingOnly, at: now, born: now, inflight: 0, frame: 0, rx: Promise.resolve(), asm: new Reassembler(), bin: new BinReassembler(), closed: false, wire, q: new SendQueue(maxLagFor(wire)), logger, sessions: new Set(), watch: new Set() };
  conns.set(c.id, c); if (!pairingOnly) presence.arrived();
  sweeper ??= setInterval(sweep, 10_000);
  setTimeout(() => { if (!c.closed && !c.ch?.ready()) close(c); }, RTC_LIMITS.connectMs + 5_000);
  if (!pc) {
    try { attachRelay(c, relayed!(a.relay!)); } catch (e) { close(c); throw e; }
    logger.info(`dashboard channel ${c.id} through the server relay (wire ${wire})`);
    return { answer, ...(wire === 2 ? { wire } : {}) };
  }
  pc.onDataChannel.subscribe((ch) => attach(logger, c, ch));
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") close(c); };
  try {
    await pc.setRemoteDescription({ type: "offer", sdp: a.sdp! });
    await setLocalAndGather(pc, await pc.createAnswer(), servers.length > 0, a.ice.some((s) => s.urls.startsWith("turn")));
    const sdp = pc.localDescription?.sdp;
    if (!validDataChannelSdp(sdp)) throw new Error("could not create a direct connection answer");
    logger.info(`direct dashboard channel ${c.id} negotiating (wire ${wire})`);
    return { sdp, answer, ...(wire === 2 ? { wire } : {}) };
  } catch (e) { close(c); throw e; }
}

export const openCount = () => conns.size;
export function closeAll() { for (const c of [...conns.values()]) close(c); }
