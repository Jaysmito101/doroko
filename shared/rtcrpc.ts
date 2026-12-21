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
  /** The tab pings this often; the device closes a channel that has been silent for `idleMs`. */
  pingMs: 10_000,
  idleMs: 45_000,
  /** The tab gives up on a channel whose pings go unanswered for this long, and reconnects. */
  deadMs: 25_000,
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
