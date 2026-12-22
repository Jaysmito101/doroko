import { x25519 } from "@noble/curves/ed25519.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

/**
 * Post-quantum hybrid End-to-End Encryption (browser <-> daemon & browser <-> server socket):
 *   - KEM:        FIPS 203 ML-KEM-768 + X25519 hybrid key encapsulation (1-RTT forward secrecy)
 *   - KDF:        HKDF-SHA-256 bound to transcript (KEM public key, ciphertext, X25519 keys, both nonces, session id)
 *   - AEAD:       AES-256-GCM (WebCrypto SubtleCrypto) with unique counter nonces + direction-bound AAD + 64-slot replay window
 *
 * Works identically in browsers and Bun with zero Node-only Buffer dependency.
 */

export const PQ_ALGO = "ML-KEM-768+X25519+AES-256-GCM";
export const MLKEM768_PK_BYTES = 1184;
export const MLKEM768_CT_BYTES = 1088;
export const X25519_PK_BYTES = 32;
const NONCE_BYTES = 16;
const HEX16 = /^[0-9a-f]{16}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

export type PqOffer = { mlkemPk: string; x25519Pk: string; nonce: string };
export type PqAnswer = { sid: string; mlkemCt: string; x25519Pk: string; nonce: string };
export type PqEnvelope = { sid: string; seq: number; iv: string; ct: string };
export type PqDir = "c" | "s";

const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randBytes(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function isB64Bytes(v: unknown, exactBytes: number): v is string {
  if (typeof v !== "string" || !B64.test(v)) return false;
  const expectedLen = Math.ceil(exactBytes / 3) * 4;
  if (v.length !== expectedLen) return false;
  try {
    return fromB64(v).length === exactBytes;
  } catch {
    return false;
  }
}

export function isPqOffer(v: unknown): v is PqOffer {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return isB64Bytes(o.mlkemPk, MLKEM768_PK_BYTES) && isB64Bytes(o.x25519Pk, X25519_PK_BYTES) && isB64Bytes(o.nonce, NONCE_BYTES);
}

export function isPqAnswer(v: unknown): v is PqAnswer {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.sid === "string" && HEX16.test(o.sid)
    && isB64Bytes(o.mlkemCt, MLKEM768_CT_BYTES) && isB64Bytes(o.x25519Pk, X25519_PK_BYTES) && isB64Bytes(o.nonce, NONCE_BYTES);
}

export function isPqEnvelope(v: unknown, maxCtChars = 16 * 1024 * 1024): v is PqEnvelope {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.sid === "string" && HEX16.test(o.sid)
    && typeof o.seq === "number" && Number.isSafeInteger(o.seq) && o.seq >= 1
    && isB64Bytes(o.iv, 12)
    && typeof o.ct === "string" && o.ct.length >= 24 && o.ct.length <= maxCtChars && B64.test(o.ct);
}

/** Sliding replay guard (64 packets unless widened) so concurrent RPCs cannot replay or reuse sequence numbers. */
class ReplayWindow {
  private max = 0;
  private mask = 0n;
  private readonly width: bigint;
  private readonly full: bigint;

  constructor(width = 64) {
    this.width = BigInt(width);
    this.full = (1n << this.width) - 1n;
  }

  /** Whether `seq` is new and inside the window, without recording it. */
  fresh(seq: number): boolean {
    if (!Number.isSafeInteger(seq) || seq < 1) return false;
    if (seq > this.max) return true;
    const diff = BigInt(this.max - seq);
    return diff < this.width && (this.mask & (1n << diff)) === 0n;
  }

  checkAndMark(seq: number): boolean {
    if (!this.fresh(seq)) return false;
    if (seq > this.max) {
      const shift = BigInt(seq - this.max);
      this.mask = shift >= this.width ? 1n : ((this.mask << shift) | 1n) & this.full;
      this.max = seq;
    } else {
      this.mask |= 1n << BigInt(this.max - seq);
    }
    return true;
  }
}

async function deriveSessionKeys(
  ssPq: Uint8Array,
  ssX: Uint8Array,
  transcript: Uint8Array,
  sid: string,
): Promise<{ keyC2S: CryptoKey; keyS2C: CryptoKey }> {
  const ikm = concatBytes(ssPq, ssX);
  const ikmKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits", "deriveKey"]);
  // Bind every key to full transcript & direction label so c->s and s->c keys are independent
  const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", concatBytes(enc.encode(sid), transcript)));
  const deriveDirKey = (label: string) => crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: enc.encode(`doroko-pqc-v1:${label}`) },
    ikmKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const [keyC2S, keyS2C] = await Promise.all([deriveDirKey("c2s"), deriveDirKey("s2c")]);
  return { keyC2S, keyS2C };
}

export class PqSession {
  readonly sid: string;
  private readonly keys: Record<PqDir, CryptoKey>;
  private readonly txSeq: Record<PqDir, number> = { c: 0, s: 0 };
  private rxWin: Record<PqDir, ReplayWindow> = { c: new ReplayWindow(), s: new ReplayWindow() };
  private readonly ivPrefix: Record<PqDir, Uint8Array<ArrayBuffer>>;
  private received = false;

  constructor(sid: string, keyC2S: CryptoKey, keyS2C: CryptoKey) {
    this.sid = sid;
    this.keys = { c: keyC2S, s: keyS2C };
    this.ivPrefix = { c: randBytes(4), s: randBytes(4) };
  }

  /**
   * Accept messages up to `width` sequence numbers behind the newest one (default 64). A channel whose sender interleaves many
   * messages (small replies overtaking a big one) agrees on a wider window when it opens; only allowed before anything arrived.
   */
  widenReplayWindow(width: number) {
    if (this.received || !Number.isInteger(width) || width < 64 || width > 4096) throw new Error("invalid replay window");
    this.rxWin = { c: new ReplayWindow(width), s: new ReplayWindow(width) };
  }

  /**
   * Takes the next sequence number for `dir` now, so a sender can fix its place in the order before the (asynchronous) sealing.
   * Each number must be passed to exactly one `encryptAt` / `sealAt`.
   */
  reserve(dir: PqDir): number {
    return ++this.txSeq[dir];
  }

  private iv(dir: PqDir, seq: number): Uint8Array<ArrayBuffer> {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > this.txSeq[dir]) throw new Error("sequence number was not reserved");
    const iv = new Uint8Array(12);
    iv.set(this.ivPrefix[dir], 0);
    const view = new DataView(iv.buffer);
    view.setUint32(4, Math.floor(seq / 0x1_0000_0000), false);
    view.setUint32(8, seq >>> 0, false);
    return iv;
  }

  encrypt(dir: PqDir, payload: unknown): Promise<PqEnvelope> {
    return this.encryptAt(dir, this.reserve(dir), payload);
  }

  async encryptAt(dir: PqDir, seq: number, payload: unknown): Promise<PqEnvelope> {
    const iv = this.iv(dir, seq);
    const aad = enc.encode(`${PQ_ALGO}|${this.sid}|${dir}|${seq}`);
    const pt = enc.encode(JSON.stringify(payload));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, this.keys[dir], pt));
    return { sid: this.sid, seq, iv: toB64(iv), ct: toB64(ct) };
  }

  async decrypt<T = unknown>(dir: PqDir, env: PqEnvelope): Promise<T> {
    if (env.sid !== this.sid) throw new Error("mismatched e2e session");
    this.received = true;
    if (!this.rxWin[dir].checkAndMark(env.seq)) throw new Error("replayed or out-of-window e2e message");
    const iv = fromB64(env.iv);
    if (iv.length !== 12) throw new Error("invalid e2e iv");
    const ct = fromB64(env.ct);
    const aad = enc.encode(`${PQ_ALGO}|${this.sid}|${dir}|${env.seq}`);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, this.keys[dir], ct);
    return JSON.parse(dec.decode(new Uint8Array(pt))) as T;
  }

  /**
   * Binary form, for channels that carry raw bytes (shared/rtcrpc.ts, wire 2): sid (8 bytes) | seq (u64 BE) | iv (12) | AES-GCM ct.
   * Its additional data differs from the JSON form's, so a message sealed one way never opens the other way.
   */
  async sealAt(dir: PqDir, seq: number, pt: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    const iv = this.iv(dir, seq);
    const aad = enc.encode(`${PQ_ALGO}|${this.sid}|${dir}|${seq}|bin`);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, this.keys[dir], pt));
    const out = new Uint8Array(SEALED_HEAD + ct.length);
    out.set(fromHex(this.sid), 0);
    const view = new DataView(out.buffer);
    view.setUint32(8, Math.floor(seq / 0x1_0000_0000), false);
    view.setUint32(12, seq >>> 0, false);
    out.set(iv, 16);
    out.set(ct, SEALED_HEAD);
    return out;
  }

  /** Opens a `sealAt` message: checked against the replay window first, recorded in it only once it authenticates. */
  async open(dir: PqDir, msg: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    if (msg.length < SEALED_HEAD + 16) throw new Error("short e2e message");
    if (toHex(msg.subarray(0, 8)) !== this.sid) throw new Error("mismatched e2e session");
    const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    const seq = view.getUint32(8, false) * 0x1_0000_0000 + view.getUint32(12, false);
    this.received = true;
    if (!this.rxWin[dir].fresh(seq)) throw new Error("replayed or out-of-window e2e message");
    const iv = msg.slice(16, SEALED_HEAD);
    const aad = enc.encode(`${PQ_ALGO}|${this.sid}|${dir}|${seq}|bin`);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, this.keys[dir], msg.slice(SEALED_HEAD)));
    if (!this.rxWin[dir].checkAndMark(seq)) throw new Error("replayed or out-of-window e2e message");
    return pt;
  }
}

/** sid + seq + iv in front of a binary sealed message. */
export const SEALED_HEAD = 8 + 8 + 12;

function fromHex(h: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Browser / initiator creates an ephemeral ML-KEM-768 + X25519 offer and finishes once the peer answers. */
export function initiateKeyExchange(): {
  offer: PqOffer;
  finish(answer: PqAnswer): Promise<PqSession>;
} {
  const pq = ml_kem768.keygen();
  const xSk = x25519.utils.randomSecretKey();
  const xPk = x25519.getPublicKey(xSk);
  const nonceA = randBytes(NONCE_BYTES);

  const offer: PqOffer = {
    mlkemPk: toB64(pq.publicKey),
    x25519Pk: toB64(xPk),
    nonce: toB64(nonceA),
  };

  return {
    offer,
    async finish(answer: PqAnswer): Promise<PqSession> {
      if (!isPqAnswer(answer)) throw new Error("invalid peer E2E handshake answer");
      const ct = fromB64(answer.mlkemCt);
      const peerXPk = fromB64(answer.x25519Pk);
      const nonceB = fromB64(answer.nonce);
      const ssPq = ml_kem768.decapsulate(ct, pq.secretKey);
      const ssX = x25519.getSharedSecret(xSk, peerXPk);
      pq.secretKey.fill(0);
      xSk.fill(0);
      const transcript = concatBytes(pq.publicKey, ct, xPk, peerXPk, nonceA, nonceB);
      const { keyC2S, keyS2C } = await deriveSessionKeys(ssPq, ssX, transcript, answer.sid);
      ssPq.fill(0);
      ssX.fill(0);
      return new PqSession(answer.sid, keyC2S, keyS2C);
    },
  };
}

/** Daemon / responder encapsulates against the client's ML-KEM-768 key + performs ephemeral X25519 ECDH. */
export async function acceptKeyExchange(offer: PqOffer): Promise<{ answer: PqAnswer; session: PqSession }> {
  if (!isPqOffer(offer)) throw new Error("invalid E2E handshake offer");
  const clientKemPk = fromB64(offer.mlkemPk);
  const clientXPk = fromB64(offer.x25519Pk);
  const nonceA = fromB64(offer.nonce);

  const { cipherText, sharedSecret: ssPq } = ml_kem768.encapsulate(clientKemPk);
  const xSk = x25519.utils.randomSecretKey();
  const xPk = x25519.getPublicKey(xSk);
  const ssX = x25519.getSharedSecret(xSk, clientXPk);
  xSk.fill(0);

  const nonceB = randBytes(NONCE_BYTES);
  const sid = toHex(randBytes(8));
  const transcript = concatBytes(clientKemPk, cipherText, clientXPk, xPk, nonceA, nonceB);
  const { keyC2S, keyS2C } = await deriveSessionKeys(ssPq, ssX, transcript, sid);
  ssPq.fill(0);
  ssX.fill(0);

  return {
    answer: { sid, mlkemCt: toB64(cipherText), x25519Pk: toB64(xPk), nonce: toB64(nonceB) },
    session: new PqSession(sid, keyC2S, keyS2C),
  };
}
