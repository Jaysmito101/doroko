import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { MAX_NOTE, type Board } from "./board.ts";
import type { Met, RelayState } from "./meet.ts";
import type { Codec } from "./rtcrpc.ts";

/**
 * Asking a device something through noticeboards (shared/board.ts), and answering there. Only for the setup of a channel.
 *
 *   - Everyone taking part has the same 32 random bytes. The label a device watches is an HMAC of them, its id and the hour, so a relay
 *     cannot tell whose it is, and labels of different hours have nothing in common. Answers go to a label made up for that one question.
 *   - Notes are sealed with AES-256-GCM under another key from the same bytes, bound to their label, and padded so their size says little.
 *   - It goes through every relay at once, so one that is down or drops it does not matter. The same note is acted on once.
 *   - This layer keeps strangers and relays out of the setup, and no more: whoever is let in is decided by the signed handshake inside.
 */
const HOUR_MS = 3600_000, SKEW_MS = 90 * 60_000, PAD = 2048, MAX_OPEN = 512 * 1024, PER_MINUTE = 240, RESEND_MS = [3000, 7000];
const td = new TextDecoder("utf-8", { fatal: true });
export type Reply = { ok: boolean; result?: unknown; error?: string };
type Ask = { v: 1; id: string; n: number; at: number; re: string; m: string; p: unknown };
const b64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const random = (n: number) => bytesToHex(crypto.getRandomValues(new Uint8Array(n)));

export class Meeting {
  private key: Promise<CryptoKey>;
  private labelKey: Uint8Array;
  private seen = new Map<string, number>();
  private minute = { at: 0, n: 0 };
  private hour = -1;
  private listening: { labels(now: string[]): void; stop(): void }[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(private o: {
    /** 32 random bytes, in hex. */ secret: string; boards: Board[]; codec: Codec | null; now?: () => number;
    /** For a device: its id, and what it does with a question. */ self?: string; answer?: (method: string, params: unknown) => Promise<Reply>;
  }) {
    const root = hexToBytes(o.secret);
    this.labelKey = hmac(sha256, root, utf8ToBytes("doroko-meet-v1|label"));
    this.key = crypto.subtle.importKey("raw", new Uint8Array(hmac(sha256, root, utf8ToBytes("doroko-meet-v1|seal"))), "AES-GCM", false, ["encrypt", "decrypt"]);
    if (!o.self || !o.answer) return;
    this.listening = o.boards.map((b) => b.watch([], (label, body) => void this.asked(label, body)));
    this.turn();
    this.timer = setInterval(() => this.turn(), 30_000);
    (this.timer as { unref?: () => void }).unref?.();
  }
  private now() { return this.o.now?.() ?? Date.now(); }
  label(to: string, hour = Math.floor(this.now() / HOUR_MS)) { return bytesToHex(hmac(sha256, this.labelKey, utf8ToBytes(`${to}|${hour}`))); }
  /** The hour changed: watch the labels of this one, and of those next to it, for clocks that are a little off. */
  private turn() {
    const hour = Math.floor(this.now() / HOUR_MS);
    if (hour === this.hour) return;
    this.hour = hour;
    const labels = [hour - 1, hour, hour + 1].map((h) => this.label(this.o.self!, h));
    for (const l of this.listening) l.labels(labels);
  }
  status(): RelayState[] { return this.o.boards.map((b) => b.status()); }
  /** Whether at least one relay may work: false once every one of them is known to be down. */
  get usable() { return this.o.boards.some((b) => b.status().state !== "failing"); }
  nudge() { for (const b of this.o.boards) b.nudge(); }
  close() { this.closed = true; clearInterval(this.timer); for (const b of this.o.boards) b.close(); }

  private async seal(label: string, v: unknown): Promise<string> {
    let body: Uint8Array<ArrayBuffer> = new Uint8Array(utf8ToBytes(JSON.stringify(v))), kind = 0;
    if (this.o.codec && body.length > 512) { const z = await this.o.codec.deflate(body); if (z.length < body.length) { body = z; kind = 1; } }
    const pt = new Uint8Array(Math.ceil((body.length + 5) / PAD) * PAD);
    pt[0] = kind; new DataView(pt.buffer).setUint32(1, body.length); pt.set(body, 5);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new Uint8Array(utf8ToBytes(label)) }, await this.key, pt));
    const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
    const text = b64(out);
    if (text.length > MAX_NOTE) throw new Error("too large for a relay");
    return text;
  }
  private async open(label: string, text: string): Promise<any> {
    const b = unb64(text);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12), additionalData: new Uint8Array(utf8ToBytes(label)) }, await this.key, b.subarray(12)));
    const n = new DataView(pt.buffer).getUint32(1);
    if (n > pt.length - 5) throw new Error("bad note");
    const body = pt.slice(5, 5 + n);
    if (pt[0] === 1 && !this.o.codec) throw new Error("bad note");
    return JSON.parse(td.decode(pt[0] === 1 ? await this.o.codec!.inflate(body, MAX_OPEN) : body));
  }

  // ---- the device ----
  private async asked(label: string, text: string) {
    let q: Ask;
    try { q = await this.open(label, text); } catch { return; } // not one of ours, or altered
    const now = this.now(), hex = (v: unknown, n: number) => typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
    if (this.closed || q?.v !== 1 || !hex(q.id, 32) || !hex(q.re, 64) || !Number.isSafeInteger(q.n) || typeof q.m !== "string" || typeof q.at !== "number" || !(Math.abs(now - q.at) < SKEW_MS)) return;
    const once = `${q.id}:${q.n}`;
    if (this.seen.has(once)) return; // the same one, from another relay
    if (now - this.minute.at > 60_000) { this.minute = { at: now, n: 0 }; for (const [k, until] of this.seen) if (until < now) this.seen.delete(k); }
    if (++this.minute.n > PER_MINUTE) return;
    this.seen.set(once, now + 2 * SKEW_MS);
    const r = await this.o.answer!(q.m, q.p).catch((e): Reply => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    if (this.closed) return;
    const back = await this.seal(q.re, { id: q.id, ...r }).catch(() => this.seal(q.re, { id: q.id, ok: false, error: "the answer is too large for a relay" }));
    for (const b of this.o.boards) b.post(q.re, back).catch(() => {});
  }

  // ---- whoever asks ----
  /** Rejects when nobody answers in `ms`, when no relay takes the question, and with the device's own refusal. */
  async ask<T>(to: string, method: string, params: unknown, ms: number): Promise<Met<T>> {
    const id = random(16), re = random(32), stops: (() => void)[] = [], timers: ReturnType<typeof setTimeout>[] = [];
    const { boards } = this.o;
    if (this.closed || !boards.length) throw new Error("no relay is set up");
    try {
      return await new Promise<Met<T>>((resolve, reject) => {
        for (const b of boards) stops.push(b.watch([re], async (label, body) => {
          try {
            const r = await this.open(label, body) as Reply & { id?: string };
            if (r?.id !== id) return;
            if (r.ok === true) resolve({ value: r.result as T, via: { by: "relay", url: b.url } });
            else reject(new Error(typeof r.error === "string" ? r.error.slice(0, 400) : "device error"));
          } catch { /* not the answer */ }
        }).stop);
        const send = async (n: number) => {
          const label = this.label(to), body = await this.seal(label, { v: 1, id, n, at: this.now(), re, m: method, p: params } satisfies Ask);
          return Promise.any(boards.map((b) => b.post(label, body)));
        };
        send(0).catch((e) => reject(new Error(e instanceof AggregateError ? "no relay could be reached" : (e as Error).message)));
        for (const [i, at] of RESEND_MS.entries()) if (at < ms - 1000) timers.push(setTimeout(() => void send(i + 1).catch(() => {}), at));
        timers.push(setTimeout(() => reject(new Error("the device did not answer through the relays")), ms));
      });
    } finally { for (const t of timers) clearTimeout(t); for (const s of stops) s(); }
  }
}
