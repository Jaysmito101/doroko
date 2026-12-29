import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { RelayState } from "./meet.ts";

/**
 * A noticeboard: anyone may post a short note under a label, and whoever watches that label gets it at once. Nothing is kept. That is all
 * shared/meeting.ts needs of a relay, so another kind of relay is another Board.
 */
export type Board = {
  readonly url: string;
  status(): RelayState;
  /** Resolves once the relay took it; rejects when it did not, or could not be reached in time. */
  post(label: string, body: string): Promise<void>;
  watch(labels: string[], on: (label: string, body: string) => void): { labels(now: string[]): void; stop(): void };
  /** The network changed: try again now, and find out whether an open connection still works. */
  nudge(): void;
  close(): void;
};

/** An "ephemeral" kind (NIP-01, 20000 to 29999): relays pass it on and do not store it. */
const KIND = 24871;
const POST_MS = 10_000, IDLE_MS = 60_000, ALIVE_MS = 40_000, ANSWER_MS = 15_000, RETRY_MAX_MS = 5 * 60_000;
export const MAX_NOTE = 100_000;
const random = (n: number) => bytesToHex(crypto.getRandomValues(new Uint8Array(n)));

/**
 * A note as Nostr wants it: signed, with a key made for this one note and thrown away, so notes cannot be tied to each other. The
 * signature proves nothing to us and is not checked on arrival: what counts is sealed inside.
 */
export function nostrNote(label: string, content: string, now = Date.now()) {
  const key = crypto.getRandomValues(new Uint8Array(32)), pubkey = bytesToHex(schnorr.getPublicKey(key)), created_at = Math.floor(now / 1000), tags = [["t", label]];
  const id = sha256(utf8ToBytes(JSON.stringify([0, pubkey, created_at, KIND, tags, content])));
  return { id: bytesToHex(id), pubkey, created_at, kind: KIND, tags, content, sig: bytesToHex(schnorr.sign(id, key)) };
}

type Watch = { id: string; labels: string[]; on: (label: string, body: string) => void };
type Post = { frame: string; id: string; done: () => void; fail: (e: Error) => void; sent: boolean; timer: ReturnType<typeof setTimeout> };

/** One Nostr relay. The connection opens when there is something to watch or post, comes back while there is, and closes when idle. */
export function nostrBoard(url: string, Socket: new (url: string) => WebSocket = WebSocket): Board {
  const watches = new Set<Watch>(), posts = new Map<string, Post>();
  let ws: WebSocket | undefined, open = false, closed = false, failures = 0, error = "", ms: number | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined, tick: ReturnType<typeof setInterval> | undefined, asked: { id: string; at: number } | undefined, usedAt = Date.now(), askedAt = 0;

  const send = (m: unknown[] | string) => { try { ws?.send(typeof m === "string" ? m : JSON.stringify(m)); } catch { /* its close follows */ } };
  const subscribe = (w: Watch) => { if (open && w.labels.length) send(["REQ", w.id, { kinds: [KIND], "#t": w.labels }]); };
  const wanted = () => watches.size > 0 || posts.size > 0;
  /** A question every relay answers: how long it takes, and whether the connection still works at all. */
  const ask = () => { if (asked || !open) return; askedAt = Date.now(); asked = { id: random(8), at: performance.now() }; send(["REQ", asked.id, { ids: [random(32)], limit: 1 }]); };
  const settle = (id: string, e?: Error) => { const p = posts.get(id); if (!p) return; posts.delete(id); clearTimeout(p.timer); if (e) p.fail(e); else p.done(); };

  const drop = (why: string) => {
    const s = ws; ws = undefined; open = false; asked = undefined; clearInterval(tick);
    if (s) { s.onopen = s.onmessage = s.onclose = s.onerror = null; try { s.close(); } catch { /* gone */ } }
    if (why) error = why;
    if (closed || !wanted()) return;
    failures++;
    clearTimeout(retry);
    retry = setTimeout(connect, Math.min(RETRY_MAX_MS, 1000 * 2 ** Math.min(failures - 1, 12)) * (0.75 + Math.random() * 0.5));
    unref(retry);
    if (failures > 1) for (const [id, p] of posts) if (!p.sent) settle(id, new Error(error)); // it was given a second try
  };
  const connect = () => {
    clearTimeout(retry); retry = undefined;
    if (ws || closed) return;
    let s: WebSocket;
    try { s = new Socket(url); } catch (e) { drop(e instanceof Error ? e.message : "could not connect"); return; }
    ws = s;
    const slow = setTimeout(() => { if (ws === s && !open) drop("did not answer"); }, ANSWER_MS); unref(slow);
    s.onopen = () => {
      if (ws !== s) return;
      clearTimeout(slow);
      open = true; usedAt = Date.now();
      for (const w of watches) subscribe(w);
      for (const p of posts.values()) { p.sent = true; send(p.frame); }
      ask();
      tick = setInterval(() => {
        const now = Date.now();
        if (!wanted() && now - usedAt > IDLE_MS) { drop(""); return; }
        if (asked && performance.now() - asked.at > ANSWER_MS) drop("stopped answering"); else if (!asked && now - askedAt > ALIVE_MS) ask();
      }, 5000);
      unref(tick);
    };
    s.onmessage = (ev) => { if (ws === s && typeof ev.data === "string" && ev.data.length <= MAX_NOTE * 1.5) hear(ev.data); };
    s.onerror = () => {};
    s.onclose = (ev) => { if (ws !== s) return; clearTimeout(slow); drop(open ? "the connection was lost" : `could not connect${ev.reason ? ": " + String(ev.reason).slice(0, 80) : ""}`); };
  };
  const hear = (raw: string) => {
    let m: unknown;
    try { m = JSON.parse(raw); } catch { return; }
    if (!Array.isArray(m)) return;
    const [kind, id, x, y] = m as unknown[], words = (v: unknown) => String(v ?? "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120);
    if (kind === "EVENT") {
      const w = [...watches].find((w) => w.id === id), note = x as { kind?: unknown; tags?: unknown; content?: unknown } | null;
      if (!w || note?.kind !== KIND || typeof note.content !== "string" || note.content.length > MAX_NOTE || !Array.isArray(note.tags)) return;
      const label = note.tags.find((t): t is [string, string] => Array.isArray(t) && t[0] === "t" && w.labels.includes(t[1]))?.[1];
      if (label) { usedAt = Date.now(); w.on(label, note.content); }
    } else if (kind === "OK" && typeof id === "string") {
      if (x === true) { error = ""; settle(id); } else if (posts.has(id)) { error = "refused a message: " + words(y); settle(id, new Error(error)); }
    } else if ((kind === "EOSE" || kind === "CLOSED") && asked && id === asked.id) {
      ms = Math.round(performance.now() - asked.at); asked = undefined; failures = 0;
      if (kind === "EOSE") { error = ""; send(["CLOSE", id]); }
    } else if (kind === "CLOSED" && [...watches].some((w) => w.id === id)) drop("refused to deliver: " + words(x));
  };
  const need = () => { usedAt = Date.now(); if (!ws && !retry && !closed) connect(); };

  return {
    url,
    status: () => ({ url, state: open ? (error && !ms ? "failing" : "open") : error ? "failing" : ws ? "connecting" : "idle", ...(ms !== undefined && open ? { ms } : {}), ...(error ? { error } : {}) }),
    post(label, body) {
      if (closed) return Promise.reject(new Error("closed"));
      if (body.length > MAX_NOTE) return Promise.reject(new Error("too large for a relay"));
      const note = nostrNote(label, body);
      return new Promise<void>((done, fail) => {
        const timer = setTimeout(() => settle(note.id, new Error(error || "did not answer")), POST_MS); unref(timer);
        const p: Post = { frame: JSON.stringify(["EVENT", note]), id: note.id, done, fail, sent: false, timer };
        posts.set(note.id, p);
        if (open) { p.sent = true; send(p.frame); usedAt = Date.now(); } else if (failures > 1) settle(note.id, new Error(error)); // known to be down: do not wait for it
        else need();
      });
    },
    watch(labels, on) {
      const w: Watch = { id: random(8), labels, on };
      watches.add(w); subscribe(w); need();
      return {
        labels(now) { w.labels = now; subscribe(w); }, // the same id again replaces what it asked for
        stop() { if (watches.delete(w) && open) send(["CLOSE", w.id]); usedAt = Date.now(); },
      };
    },
    nudge() { failures = 0; if (open) { asked = undefined; ask(); } else if (wanted()) { clearTimeout(retry); retry = undefined; connect(); } },
    close() { closed = true; clearTimeout(retry); drop(""); for (const id of [...posts.keys()]) settle(id, new Error("closed")); watches.clear(); },
  };
}
const unref = (t: unknown) => (t as { unref?: () => void }).unref?.();

/** How long a message takes to come back from the relay to whoever watches for it, in ms. */
export async function tryBoard(b: Board, bytes = 4096): Promise<number> {
  const label = random(32), body = random(bytes / 2);
  let stop = () => {}, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<number>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(b.status().error || "nothing came back")), 12_000);
      let at = 0;
      stop = b.watch([label], (_, got) => { if (got === body) resolve(Math.round(performance.now() - at)); }).stop;
      const go = () => { at = performance.now(); b.post(label, body).catch(reject); };
      const wait = () => { const s = b.status(); if (s.ms !== undefined) go(); else if (s.state === "failing") reject(new Error(s.error)); else setTimeout(wait, 50); }; // timed from when it is connected
      wait();
    });
  } finally { clearTimeout(timer); stop(); }
}
