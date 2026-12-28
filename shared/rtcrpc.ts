/**
 * Device requests over a direct WebRTC DataChannel (dashboard tab <-> daemon).
 *
 * The server only negotiates: the tab sends `rtc.open` (its SDP offer, a fresh post-quantum key offer and, when configured, short-lived
 * TURN credentials) inside the already authenticated device E2E session, so the server relays ciphertext and never sees the SDP or ICE
 * candidates. Afterwards every request and reply travels over the DataChannel, end-to-end encrypted with the channel's own PqSession
 * (on top of DTLS). If a direct path is impossible the channel goes through a standard TURN server: a generic relay that sees only DTLS.
 *
 * Messages are split into frames (DataChannels cap message size); a ping keeps NAT bindings open and tells both ends the path is alive.
 * Each request carries an id that the device remembers for a while, so a request resent after a dropped connection returns the original
 * result instead of running twice.
 */
export const RPC_CHANNEL = "doroko-rpc";
export const FRAME_CHARS = 15_000;
export const MAX_MESSAGE_CHARS = 64 * 1024 * 1024;
export const MAX_FRAMES = Math.ceil(MAX_MESSAGE_CHARS / FRAME_CHARS);
export const PING = "p";
export const PONG = "q";
/** Client and request ids: random, url-safe. */
export const RTC_ID = /^[A-Za-z0-9_-]{8,64}$/;

export const RTC_LIMITS = {
  /** The tab pings this often; the device closes a channel that has been silent for `idleMs` (long enough for a phone to come back to it). */
  pingMs: 8_000,
  idleMs: 5 * 60_000,
  /** The tab gives up on a channel whose pings go unanswered for this long, and reconnects. */
  deadMs: 20_000,
  /** Coming back to the tab or the network: an open channel must answer within this, or it is replaced. */
  probeMs: 3_000,
  /** Setting up a channel (ICE + DTLS + SCTP) must finish within this. */
  connectMs: 20_000,
  /** Requests a device runs at once on one channel (more are answered "device busy", which the tab retries). */
  inflight: 16,
  /** Channels a device keeps open at once (tabs, devices). */
  channels: 24,
  /** Finished results the device keeps for resends, by count, size and age. */
  doneCount: 512,
  doneChars: 16 * 1024 * 1024,
  doneMs: 3 * 60_000,
};

export type RtcIceServer = { urls: string; username?: string; credential?: string };
/** STUN/TURN servers the tab passes to the device for one channel (the server issues the TURN credentials, valid for a short time). */
export function validIceServers(v: unknown): RtcIceServer[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 6) return null;
  const out: RtcIceServer[] = [];
  for (const s of v) {
    if (!s || typeof s !== "object") return null;
    const { urls, username, credential } = s as Record<string, unknown>;
    if (typeof urls !== "string" || urls.length > 256 || !/^(stun|turn|turns):[A-Za-z0-9.\-[\]:]+(\?transport=(udp|tcp))?$/.test(urls)) return null;
    if (username !== undefined && (typeof username !== "string" || username.length > 256 || /[\x00-\x1f\x7f]/.test(username))) return null;
    if (credential !== undefined && (typeof credential !== "string" || credential.length > 256 || /[\x00-\x1f\x7f]/.test(credential))) return null;
    out.push({ urls, ...(username !== undefined ? { username } : {}), ...(credential !== undefined ? { credential } : {}) });
  }
  return out;
}

/** One message as DataChannel frames. */
export function toFrames(text: string, frame: number): string[] {
  const n = Math.max(1, Math.ceil(text.length / FRAME_CHARS));
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(JSON.stringify({ f: frame, i, n, d: text.slice(i * FRAME_CHARS, (i + 1) * FRAME_CHARS) }));
  return out;
}

/** Puts frames back together. `add` returns the whole message when its last frame arrives, null while waiting, or "bad" for a malformed or oversized one. */
export class Reassembler {
  private parts = new Map<number, { n: number; got: number; chunks: string[] }>();
  private chars = 0;
  add(raw: string): string | null | "bad" {
    let m: unknown;
    try { m = JSON.parse(raw); } catch { return "bad"; }
    if (!m || typeof m !== "object") return "bad";
    const { f, i, n, d } = m as Record<string, unknown>;
    if (!Number.isSafeInteger(f) || (f as number) < 0 || !Number.isInteger(n) || (n as number) < 1 || (n as number) > MAX_FRAMES
      || !Number.isInteger(i) || (i as number) < 0 || (i as number) >= (n as number) || typeof d !== "string" || d.length > FRAME_CHARS) return "bad";
    if (n === 1) return d;
    let p = this.parts.get(f as number);
    if (!p) { p = { n: n as number, got: 0, chunks: new Array(n as number) }; this.parts.set(f as number, p); }
    if (p.n !== n || p.chunks[i as number] !== undefined) return "bad";
    this.chars += d.length;
    if (this.chars > MAX_MESSAGE_CHARS) return "bad";
    p.chunks[i as number] = d; p.got++;
    if (p.got < p.n) return null;
    this.parts.delete(f as number);
    const text = p.chunks.join("");
    this.chars -= text.length;
    return text;
  }
}

/** What the tab sends inside the channel (encrypted), and what the device answers. */
export type RtcRequest = { id: string; method: string; params: unknown };
export type RtcReply = { id: string; ok: boolean; result?: unknown; error?: string };

// ---------------- wire 2: binary frames, compression, and the send scheduler ----------------
/**
 * Wire versions, agreed in `rtc.open` (the tab offers `wire: 2`, a device that knows it answers `wire: 2`; anything else is wire 1):
 *   1: text frames (JSON) carrying a base64 PqEnvelope; the original format, still spoken with older tabs and daemons.
 *   2: binary frames carrying `PqSession.sealAt` bytes, whose plaintext is one kind byte (0 JSON, 1 deflate-raw JSON) and the body.
 *      Pings stay the one-character text frames. The replay window is RTC_REPLAY_WIDE so small replies can overtake big ones.
 */
export const RTC_WIRE = 2;
export const RTC_REPLAY_WIDE = 1024;
export const FRAME_BYTES = 16 * 1024;
const FRAME_HEAD = 13; // magic, frame (u32), index (u32), count (u32)
const FRAME_MAGIC = 0xd2;
export const MAX_MESSAGE_BYTES = 48 * 1024 * 1024;
const MAX_BIN_FRAMES = Math.ceil(MAX_MESSAGE_BYTES / FRAME_BYTES);
/** A decompressed message may not exceed this (a small compressed message must not expand without bound). */
export const MAX_PLAIN_BYTES = 64 * 1024 * 1024;
/** Smaller messages are not worth compressing. */
export const COMPRESS_MIN = 1024;
/** Each end keeps about this much queued in its DataChannel; the rest waits in the scheduler, where small messages can go first. */
export const SEND_HIGH = 256 * 1024;
export const SEND_LOW = 64 * 1024;

/**
 * Messages that may carry secrets are never compressed: compressing a secret next to text an attacker chooses can leak it through
 * the message's size (CRIME/BREACH), and a network observer sees sizes.
 */
export const mayCompress = (method: string | undefined) =>
  !!method && !/^(vault\.|account\.|terminal\.|e2e\.|rtc\.|peer\.)/.test(method) && method !== "chat.secret";

/** One sealed message as binary frames. Each frame owns its buffer (it can be transferred to another thread). */
export function toBinFrames(msg: Uint8Array, frame: number): Uint8Array<ArrayBuffer>[] {
  const n = Math.max(1, Math.ceil(msg.length / FRAME_BYTES));
  const out: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < n; i++) {
    const part = msg.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES);
    const f = new Uint8Array(FRAME_HEAD + part.length);
    const v = new DataView(f.buffer);
    f[0] = FRAME_MAGIC;
    v.setUint32(1, frame >>> 0, false); v.setUint32(5, i, false); v.setUint32(9, n, false);
    f.set(part, FRAME_HEAD);
    out.push(f);
  }
  return out;
}

/** Puts binary frames back together: the whole message when its last frame arrives, null while waiting, "bad" for a malformed one. */
export class BinReassembler {
  private parts = new Map<number, { n: number; got: number; chunks: Uint8Array[] }>();
  private bytes = 0;
  add(f: Uint8Array): Uint8Array | null | "bad" {
    if (f.length < FRAME_HEAD || f[0] !== FRAME_MAGIC) return "bad";
    const v = new DataView(f.buffer, f.byteOffset, f.byteLength);
    const frame = v.getUint32(1, false), i = v.getUint32(5, false), n = v.getUint32(9, false);
    const d = f.subarray(FRAME_HEAD);
    if (n < 1 || n > MAX_BIN_FRAMES || i >= n || d.length > FRAME_BYTES) return "bad";
    if (n === 1) return d;
    let p = this.parts.get(frame);
    if (!p) { p = { n, got: 0, chunks: new Array(n) }; this.parts.set(frame, p); }
    if (p.n !== n || p.chunks[i] !== undefined) return "bad";
    this.bytes += d.length;
    if (this.bytes > MAX_MESSAGE_BYTES) return "bad";
    p.chunks[i] = d; p.got++;
    if (p.got < p.n) return null;
    this.parts.delete(frame);
    let total = 0;
    for (const c of p.chunks) total += c.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of p.chunks) { out.set(c, off); off += c.length; }
    this.bytes -= total;
    return out;
  }
}

/** Compression each side brings (zlib in the daemon, CompressionStream in the browser). `inflate` must fail past `max` bytes. */
export type Codec = {
  deflate(b: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
  inflate(b: Uint8Array<ArrayBuffer>, max: number): Promise<Uint8Array<ArrayBuffer>>;
};
const te = new TextEncoder(), td = new TextDecoder("utf-8", { fatal: true });
/** A wire 2 plaintext: kind byte + body, deflated when allowed, big enough, and actually smaller. */
export async function packPlain(json: string, codec: Codec | null, compress: boolean): Promise<Uint8Array<ArrayBuffer>> {
  const body = te.encode(json);
  if (codec && compress && body.length >= COMPRESS_MIN) {
    try {
      const z = await codec.deflate(body);
      if (z.length < body.length * 0.9) { const out = new Uint8Array(1 + z.length); out[0] = 1; out.set(z, 1); return out; }
    } catch { /* sent as it is */ }
  }
  const out = new Uint8Array(1 + body.length); out[0] = 0; out.set(body, 1);
  return out;
}
export async function unpackPlain(pt: Uint8Array<ArrayBuffer>, codec: Codec | null): Promise<string> {
  if (pt.length < 1 || pt.length > MAX_PLAIN_BYTES) throw new Error("bad message");
  if (pt[0] === 0) return td.decode(pt.subarray(1));
  if (pt[0] === 1 && codec) return td.decode(await codec.inflate(pt.slice(1), MAX_PLAIN_BYTES));
  throw new Error("bad message kind");
}

export type OutFrame = string | Uint8Array<ArrayBuffer>;
type Held = { seq: number; lane: string; frames: OutFrame[] | null; i: number; left: number };
const frameSize = (f: OutFrame) => typeof f === "string" ? f.length : f.byteLength;

/**
 * What a channel end sends next. Every message takes its place (its sequence number) when it is created, gets its frames once it is
 * sealed, and then:
 *   - pings and pongs go first;
 *   - messages in one lane (e.g. a terminal's output, or all pushes) keep their order; different lanes interleave frame by frame,
 *     and the message with the fewest bytes left goes next, so a small reply never waits behind a big one;
 *   - a message overtaken by `maxLag` later ones gets the channel to itself until it is through, so the receiver's replay window
 *     (64 on wire 1, RTC_REPLAY_WIDE on wire 2) is never outrun.
 */
export class SendQueue {
  private held: Held[] = [];
  private urgent: OutFrame[] = [];
  private sentSeq = 0;
  constructor(private readonly maxLag: number) {}
  hold(seq: number, lane: string): Held {
    const h: Held = { seq, lane, frames: null, i: 0, left: Infinity };
    this.held.push(h);
    return h;
  }
  fill(h: Held, frames: OutFrame[]) {
    h.frames = frames; h.left = 0;
    for (const f of frames) h.left += frameSize(f);
  }
  /** A message that will never be sent (it failed to seal). */
  drop(h: Held) { const k = this.held.indexOf(h); if (k >= 0) this.held.splice(k, 1); }
  ping(f: OutFrame) { this.urgent.push(f); }
  get pending() { return this.urgent.length + this.held.length; }
  /** The next frame to send; with `room` false only a ping or pong (they never wait for the channel to drain). */
  next(room = true): OutFrame | undefined {
    if (this.urgent.length) return this.urgent.shift();
    if (!room) return undefined;
    let pick: Held | undefined, oldest: Held | undefined;
    const lanes = new Set<string>();
    for (const h of this.held) {
      if (!oldest || h.seq < oldest.seq) oldest = h;
      if (lanes.has(h.lane)) continue; // only the first message of each lane may go
      lanes.add(h.lane);
      if (h.frames && (!pick || h.left < pick.left || (h.left === pick.left && h.seq < pick.seq))) pick = h;
    }
    if (oldest && this.sentSeq - oldest.seq >= this.maxLag) pick = oldest.frames ? oldest : undefined;
    if (!pick?.frames) return undefined;
    const f = pick.frames[pick.i++]!;
    pick.left -= frameSize(f);
    if (pick.i >= pick.frames.length) {
      this.held.splice(this.held.indexOf(pick), 1);
      if (pick.seq > this.sentSeq) this.sentSeq = pick.seq;
    }
    return f;
  }
}
/** The lag a sender allows for each wire version (half the receiver's replay window, leaving room for messages being sealed). */
export const maxLagFor = (wire: number) => wire === 2 ? RTC_REPLAY_WIDE / 2 : 40;
