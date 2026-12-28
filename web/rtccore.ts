import { initiateKeyExchange, isPqEnvelope, type PqAnswer, type PqOffer, type PqSession } from "../shared/pqc.ts";
import {
  BinReassembler, MAX_PLAIN_BYTES, PING, PONG, RTC_LIMITS, RTC_REPLAY_WIDE, RTC_WIRE, Reassembler, SendQueue, mayCompress, maxLagFor,
  packPlain, toBinFrames, toFrames, unpackPlain, type Codec, type RtcReply,
} from "../shared/rtcrpc.ts";

/**
 * The tab's half of each direct device channel that does not need the page: the channel's key exchange and keys, encryption,
 * compression, framing, the send scheduler and the keepalive pings. It runs in a Web Worker (web/rtcworker.ts) so a busy or hidden
 * page (another tab in front, a long render) never delays pings or big replies; the page keeps only the RTCPeerConnection and its
 * DataChannel, which browsers do not offer to workers, and passes frames through. The session keys never leave the worker.
 *
 * It talks only in messages (CoreIn / CoreOut), so the page can also run it in-thread when a worker cannot start.
 */
export type CoreIn =
  /** Start a key exchange for channel `ch`: answered with "offer". */
  | { t: "kx"; ch: number }
  /** The device's answer: answered with "ready" (or "lost"). `wire` is the format the device agreed to. */
  | { t: "start"; ch: number; answer: PqAnswer; wire: number }
  /** The DataChannel opened; `bytes` is the room it has. Pings start. */
  | { t: "open"; ch: number; bytes: number }
  /** A frame from the DataChannel. */
  | { t: "rx"; ch: number; data: string | ArrayBuffer }
  | { t: "req"; ch: number; id: string; method: string; params: unknown }
  /** The page sent every batch up to `batch`; the DataChannel has room for `bytes` more. */
  | { t: "room"; ch: number; batch: number; bytes: number }
  /** Check the channel now (the page came back to the front, or the network did). */
  | { t: "ping"; ch: number }
  | { t: "close"; ch: number };
export type CoreOut =
  | { t: "offer"; ch: number; offer: PqOffer; wire: number }
  | { t: "ready"; ch: number }
  /** Frames for the page to send, in order. */
  | { t: "tx"; ch: number; batch: number; frames: (string | ArrayBuffer)[] }
  | { t: "reply"; ch: number; reply: RtcReply }
  /** Something the device sent on its own (result of a reply with id ""). */
  | { t: "push"; ch: number; push: unknown }
  /** How long a ping took to come back, in ms. */
  | { t: "rtt"; ch: number; ms: number }
  | { t: "lost"; ch: number; why: string };
type Post = (m: CoreOut, transfer?: Transferable[]) => void;

async function through(b: Uint8Array<ArrayBuffer>, ts: TransformStream<Uint8Array, Uint8Array>, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = new Blob([b]).stream().pipeThrough(ts).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { void reader.cancel().catch(() => {}); throw new Error("message too large"); }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
const streamsWork = (() => {
  try { new CompressionStream("deflate-raw"); new DecompressionStream("deflate-raw"); return true; } catch { return false; }
})();
const streamCodec: Codec | null = streamsWork ? {
  deflate: (b) => through(b, new CompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>, MAX_PLAIN_BYTES),
  inflate: (b, max) => through(b, new DecompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>, max),
} : null;

type Chan = {
  ch: number; kx?: ReturnType<typeof initiateKeyExchange>; sess?: PqSession; wire: 1 | 2; open: boolean;
  asm: Reassembler; bin: BinReassembler; q: SendQueue; frame: number; rx: Promise<void>;
  batch: number; credit: number; inFlight: Map<number, number>; lastRx: number; pinger?: ReturnType<typeof setInterval>;
  /** When the ping timer last ran: a long gap means this device slept, not that the other end went silent. */
  tick: number; probing?: ReturnType<typeof setTimeout>;
  /** When the ping that has no answer yet went out. */
  pinged?: number;
};

/** `codec` replaces the browser's compression streams (tests and tools outside a browser). */
export function createCore(post: Post, opts: { codec?: Codec | null } = {}): (m: CoreIn) => void {
  const chans = new Map<number, Chan>();
  const codec = opts.codec === undefined ? streamCodec : opts.codec;
  const WIRE = codec ? RTC_WIRE : 1; // the newest format this end speaks: wire 2 needs deflate-raw

  const lose = (c: Chan, why: string) => {
    if (!chans.has(c.ch)) return;
    chans.delete(c.ch);
    clearInterval(c.pinger); clearTimeout(c.probing);
    post({ t: "lost", ch: c.ch, why });
  };

  /** Hand the page as many frames as the DataChannel has room for (pings always go). */
  const pump = (c: Chan) => {
    if (!c.open || !chans.has(c.ch)) return;
    const frames: (string | ArrayBuffer)[] = [], transfer: ArrayBuffer[] = [];
    let bytes = 0;
    for (;;) {
      const f = c.q.next(c.credit - bytes > 0);
      if (f === undefined) break;
      if (typeof f === "string") { frames.push(f); bytes += f.length; }
      else { frames.push(f.buffer); transfer.push(f.buffer); bytes += f.byteLength; }
    }
    if (!frames.length) return;
    const batch = ++c.batch;
    c.inFlight.set(batch, bytes);
    c.credit -= bytes;
    post({ t: "tx", ch: c.ch, batch, frames }, transfer);
  };

  const sendPing = (c: Chan) => { c.pinged ??= performance.now(); c.q.ping(PING); pump(c); };
  const ping = (c: Chan) => {
    if (!c.open) return;
    const now = Date.now(), slept = now - c.tick > RTC_LIMITS.pingMs * 2;
    c.tick = now;
    if (slept) return probe(c);
    if (now - c.lastRx > RTC_LIMITS.deadMs) return lose(c, "the device stopped answering");
    sendPing(c);
  };
  /** Is it still there? Anything heard within `probeMs` says so: a phone that slept keeps a channel that survived, and drops a dead one at once. */
  const probe = (c: Chan) => {
    if (!c.open || c.probing) return;
    const at = Date.now();
    sendPing(c);
    c.probing = setTimeout(() => { c.probing = undefined; if (c.lastRx < at) lose(c, "the device stopped answering"); }, RTC_LIMITS.probeMs);
  };

  const deliver = (c: Chan, reply: RtcReply) => {
    if (reply?.id === "") post({ t: "push", ch: c.ch, push: reply.result });
    else if (reply && typeof reply.id === "string") post({ t: "reply", ch: c.ch, reply });
  };

  const receive = async (c: Chan, whole: string | Uint8Array) => {
    const sess = c.sess!;
    let reply: RtcReply;
    if (typeof whole === "string") {
      const env: unknown = JSON.parse(whole);
      if (!isPqEnvelope(env, RTC_LIMITS.doneChars * 4)) throw new Error("bad frame");
      reply = await sess.decrypt<RtcReply>("s", env);
    } else {
      reply = JSON.parse(await unpackPlain(await sess.open("s", whole), codec));
    }
    if (chans.has(c.ch)) deliver(c, reply);
  };

  const request = (c: Chan, id: string, method: string, params: unknown) => {
    const sess = c.sess!;
    const seq = sess.reserve("c");
    const held = c.q.hold(seq, method === "terminal.signal" ? "terminal" : `r:${id}`); // what is typed keeps its order
    void (async () => {
      if (c.wire === 2) {
        const pt = await packPlain(JSON.stringify({ id, method, params }), codec, mayCompress(method));
        c.q.fill(held, toBinFrames(await sess.sealAt("c", seq, pt), c.frame++));
      } else {
        c.q.fill(held, toFrames(JSON.stringify(await sess.encryptAt("c", seq, { id, method, params })), c.frame++));
      }
      pump(c);
    })().catch(() => { c.q.drop(held); lose(c, "could not send a request"); });
  };

  return (m: CoreIn) => {
    if (m.t === "kx") {
      const kx = initiateKeyExchange();
      chans.set(m.ch, {
        ch: m.ch, kx, wire: 1, open: false, asm: new Reassembler(), bin: new BinReassembler(), q: new SendQueue(maxLagFor(1)),
        frame: 0, rx: Promise.resolve(), batch: 0, credit: 0, inFlight: new Map(), lastRx: Date.now(), tick: Date.now(),
      });
      post({ t: "offer", ch: m.ch, offer: kx.offer, wire: WIRE });
      return;
    }
    const c = chans.get(m.ch);
    if (!c) return;
    switch (m.t) {
      case "start": {
        const kx = c.kx;
        c.kx = undefined;
        if (!kx) return lose(c, "unexpected answer");
        c.wire = m.wire >= 2 && WIRE >= 2 ? 2 : 1;
        c.q = new SendQueue(maxLagFor(c.wire));
        void kx.finish(m.answer).then((sess) => {
          if (c.wire === 2) sess.widenReplayWindow(RTC_REPLAY_WIDE);
          c.sess = sess;
          if (chans.has(c.ch)) post({ t: "ready", ch: c.ch });
        }, () => lose(c, "the device sent an invalid key exchange answer"));
        return;
      }
      case "open":
        if (!c.sess || c.open) return;
        c.open = true; c.credit = m.bytes; c.lastRx = c.tick = Date.now();
        // Worker timers keep running when the page is in the background, so the channel stays alive while you look elsewhere.
        c.pinger = setInterval(() => ping(c), RTC_LIMITS.pingMs);
        sendPing(c); // says how fast this path is
        return;
      case "rx": {
        if (!c.sess) return lose(c, "data before the key exchange");
        c.lastRx = Date.now();
        let whole: string | Uint8Array | null | "bad";
        if (typeof m.data === "string") {
          if (m.data === PONG) {
            if (c.pinged !== undefined) { post({ t: "rtt", ch: c.ch, ms: performance.now() - c.pinged }); c.pinged = undefined; }
            return;
          }
          whole = c.wire === 1 ? c.asm.add(m.data) : "bad";
        } else {
          whole = c.wire === 2 ? c.bin.add(new Uint8Array(m.data)) : c.asm.add(new TextDecoder().decode(m.data));
        }
        if (whole === "bad") return lose(c, "the device sent a malformed frame");
        if (whole === null) return;
        const msg = whole;
        c.rx = c.rx.then(() => receive(c, msg)).catch(() => lose(c, "could not read a reply"));
        return;
      }
      case "req":
        if (!c.sess) return post({ t: "reply", ch: c.ch, reply: { id: m.id, ok: false, error: "not connected" } });
        return request(c, m.id, m.method, m.params);
      case "room": {
        let after = 0;
        for (const [b, n] of c.inFlight) { if (b <= m.batch) c.inFlight.delete(b); else after += n; }
        c.credit = m.bytes - after;
        return pump(c);
      }
      case "ping": return probe(c);
      case "close": chans.delete(c.ch); clearInterval(c.pinger); clearTimeout(c.probing); return;
    }
  };
}
