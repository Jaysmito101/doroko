import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { acceptKeyExchange, initiateKeyExchange, isPqAnswer, isPqEnvelope, isPqOffer, type PqAnswer, type PqEnvelope, type PqOffer, type PqSession } from "../shared/pqc.ts";
import { validPeerOp, type PeerOp, type SendOp, type ShellOp } from "../shared/peerops.ts";
import { fingerprint, verifySignature, type Identity } from "./identity.ts";
import type { Logger } from "./log.ts";

/**
 * End-to-end encrypted, authenticated channels between two of the person's devices (agent messages, remote commands).
 *
 *   - The server relays opaque blobs and cannot read or alter them: each channel is a fresh ML-KEM-768 + X25519 key exchange (shared/pqc.ts)
 *     with AES-256-GCM, so past channels stay safe even if keys leak later.
 *   - Both ends SIGN their half of the handshake with their long-term Ed25519 identity (daemon/identity.ts), bound to both device ids, so the
 *     server cannot sit in the middle. Each device remembers the key of every device it has talked to (peers.json) and refuses a changed one,
 *     like SSH. The first contact is trust-on-first-use: compare the fingerprints (`doroko fingerprint` on each device) to be sure of it.
 *   - Requests are validated by the RECEIVING device after decrypting (shared/peerops.ts); the server cannot vouch for them.
 */
export class PeerError extends Error {}

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const SIG = /^[0-9a-f]{128}$/;
const MAX_ENVELOPE_CHARS = 400_000;
const SESSION_IDLE_MS = 5 * 60_000;
const MAX_SESSIONS = 16;
const te = new TextEncoder();

// ---------------- what this device knows about other devices' keys ----------------
export type Pin = { name: string; idpk: string; at: number };
export class PinStore {
  private data: Record<string, Pin> = {};
  private seen = "";
  constructor(private file: string) { this.refresh(); }
  /** The file is also edited by the CLI (`doroko peers forget`) while the daemon runs: look again whenever it changed. */
  private refresh() {
    let sig = "none";
    try { const st = statSync(this.file); sig = `${st.mtimeMs}:${st.size}`; } catch { /* none yet */ }
    if (sig === this.seen) return;
    this.seen = sig;
    this.data = {};
    try { const j = JSON.parse(readFileSync(this.file, "utf8")); if (j && typeof j === "object" && j.devices && typeof j.devices === "object") this.data = j.devices; } catch { /* none yet */ }
  }
  private save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify({ v: 1, devices: this.data }), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, this.file);
    this.seen = ""; // re-read next time (the file's own stamp is the truth)
  }
  check(id: string, idpk: string): "new" | "same" | "changed" { this.refresh(); const p = this.data[id]; return !p ? "new" : p.idpk === idpk ? "same" : "changed"; }
  pin(id: string, name: string, idpk: string) { this.refresh(); this.data[id] = { name: name.slice(0, 64), idpk, at: this.data[id]?.at ?? Date.now() }; this.save(); }
  list() { this.refresh(); return Object.entries(this.data).map(([id, p]) => ({ id, ...p, fingerprint: fingerprint(p.idpk) })); }
  /** Forget a device by id or name (case-insensitive) so its (new) key is learned again. Returns how many were forgotten. */
  forget(who: string): number {
    this.refresh();
    const w = who.toLowerCase();
    let n = 0;
    for (const [id, p] of Object.entries(this.data)) if (id.toLowerCase() === w || p.name.toLowerCase() === w) { delete this.data[id]; n++; }
    if (n) this.save();
    return n;
  }
}

// ---------------- the server, as the relay it is ----------------
export type PeerInfo = { id: string; name: string; idpk: string };
export type PeerLink = {
  /** The server's record of another of this account's devices: its id, name and public identity key (it cannot be trusted to be right: it is checked). */
  lookup(who: { name?: string; id?: string }): Promise<PeerInfo>;
  open(to: string, body: { offer: PqOffer; sig: string }): Promise<{ answer: PqAnswer; sig: string }>;
  rpc(to: string, env: PqEnvelope): Promise<PqEnvelope>;
};

/** What this device does when a channel's request arrives (policy checks live there too). */
export type PeerHandlers = {
  shell(peer: { id: string; name: string }, op: ShellOp): Promise<unknown>;
  send(peer: { id: string; name: string }, op: SendOp): Promise<unknown>;
};

export type Contact = { id: string; name: string; fingerprint: string; firstContact: boolean };

const offerText = (o: PqOffer) => `${o.mlkemPk}|${o.x25519Pk}|${o.nonce}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const openMsg = (from: string, to: string, o: PqOffer) => te.encode(`doroko-peer-v1|open|${from}|${to}|${offerText(o)}`);
const answerMsg = (from: string, to: string, o: PqOffer, a: PqAnswer) => te.encode(`doroko-peer-v1|answer|${from}|${to}|${sha(offerText(o))}|${a.sid}|${a.mlkemCt}|${a.x25519Pk}|${a.nonce}`);

export class Channel {
  constructor(private node: PeerNode, private session: PqSession, readonly contact: Contact, private idpk: string) {}
  /** Remember this device's key (first contact only). Call it once the person has agreed to go ahead. */
  commit() { this.node.pinIfNew(this.contact.id, this.contact.name, this.idpk); }
  async call<T = unknown>(op: PeerOp): Promise<T> {
    const env = await this.session.encrypt("c", op);
    const back = await this.node.link.rpc(this.contact.id, env);
    if (!isPqEnvelope(back, MAX_ENVELOPE_CHARS)) throw new PeerError("the other device sent something that is not an encrypted reply");
    let res: { ok?: unknown; result?: unknown; error?: unknown };
    try { res = await this.session.decrypt("s", back); } catch { throw new PeerError("could not decrypt the other device's reply (it was altered, or is not that device)"); }
    if (res.ok !== true) throw new PeerError(typeof res.error === "string" ? res.error.slice(0, 400) : "the other device refused");
    return res.result as T;
  }
}

type Entry = { session: PqSession; peerId: string; name: string; at: number };

export class PeerNode {
  private sessions = new Map<string, Entry>();
  private rate = new Map<string, number[]>();
  constructor(readonly opts: { id: string; identity: Identity; pins: PinStore; link: PeerLink; handlers: PeerHandlers; logger: Logger }) {}
  get link() { return this.opts.link; }
  pinIfNew(id: string, name: string, idpk: string) { if (this.opts.pins.check(id, idpk) === "new") this.opts.pins.pin(id, name, idpk); }

  // ---------- starting a channel to another device ----------
  async connect(who: { name?: string; id?: string }): Promise<Channel> {
    const { id: me, identity, pins, link } = this.opts;
    const info = await link.lookup(who);
    if (!ID.test(info.id) || info.id === me) throw new PeerError("that is this device");
    if (!/^[0-9a-f]{64}$/.test(info.idpk)) throw new PeerError(`"${info.name}" has no encryption key yet: update Doroko on it (the encrypted channel needs the newer daemon)`);
    const state = pins.check(info.id, info.idpk);
    if (state === "changed") throw new PeerError(`the encryption key of "${info.name}" is not the one this device remembers. Either it was reinstalled or reset, or someone is intercepting. Compare the fingerprints (doroko fingerprint on that device, doroko peers here); if it is expected, run: doroko peers forget "${info.name}"`);
    const hs = initiateKeyExchange();
    const sig = identity.sign(openMsg(me, info.id, hs.offer));
    const r = await link.open(info.id, { offer: hs.offer, sig });
    if (!r || !isPqAnswer(r.answer) || typeof r.sig !== "string" || !SIG.test(r.sig)) throw new PeerError("the other device sent an invalid handshake answer");
    if (!verifySignature(info.idpk, answerMsg(me, info.id, hs.offer, r.answer), r.sig)) throw new PeerError(`the handshake with "${info.name}" is not signed by its key: it was altered on the way, or the key is not that device's. Nothing was sent`);
    const session = await hs.finish(r.answer);
    return new Channel(this, session, { id: info.id, name: info.name, fingerprint: fingerprint(info.idpk), firstContact: state === "new" }, info.idpk);
  }

  // ---------- another device started a channel to this one (called from the server's relay) ----------
  async handleOpen(p: { from: string; offer: PqOffer; sig: string }): Promise<{ answer: PqAnswer; sig: string }> {
    const { id: me, identity, pins, link, logger } = this.opts;
    if (!ID.test(p.from) || p.from === me || !isPqOffer(p.offer) || typeof p.sig !== "string" || !SIG.test(p.sig)) throw new PeerError("invalid channel request");
    const info = await link.lookup({ id: p.from });
    if (info.id !== p.from || !/^[0-9a-f]{64}$/.test(info.idpk)) throw new PeerError("unknown device");
    const state = pins.check(p.from, info.idpk);
    if (state === "changed") { logger.warn(`peer channel refused: the key of "${info.name}" changed (doroko peers forget "${info.name}" if that is expected)`); throw new PeerError("your encryption key is not the one this device remembers for you"); }
    if (!verifySignature(info.idpk, openMsg(p.from, me, p.offer), p.sig)) { logger.warn(`peer channel refused: bad signature claiming to be "${info.name}"`); throw new PeerError("bad signature"); }
    if (state === "new") { pins.pin(p.from, info.name, info.idpk); logger.warn(`peer channel: remembered the key of "${info.name}" (${fingerprint(info.idpk)}); compare it with \`doroko fingerprint\` on that device`); }
    this.prune();
    const { answer, session } = await acceptKeyExchange(p.offer);
    this.sessions.set(answer.sid, { session, peerId: p.from, name: info.name.slice(0, 64), at: Date.now() });
    return { answer, sig: identity.sign(answerMsg(p.from, me, p.offer, answer)) };
  }

  /** A request on an open channel. Everything wrong BEFORE decrypting is a plain refusal; after that, answers (errors too) are encrypted. */
  async handleRpc(p: { from: string; env: PqEnvelope }): Promise<PqEnvelope> {
    if (!ID.test(p.from) || !isPqEnvelope(p.env, MAX_ENVELOPE_CHARS)) throw new PeerError("invalid channel message");
    const entry = this.sessions.get(p.env.sid);
    if (!entry || Date.now() - entry.at > SESSION_IDLE_MS) { this.sessions.delete(p.env.sid); throw new PeerError("unknown or expired channel"); }
    if (entry.peerId !== p.from) throw new PeerError("that channel belongs to another device");
    entry.at = Date.now();
    const inner = await entry.session.decrypt<unknown>("c", p.env); // throws on tampering or replay
    const reply = (r: { ok: true; result: unknown } | { ok: false; error: string }) => entry.session.encrypt("s", r);
    const op = validPeerOp(inner);
    if (!op) return reply({ ok: false, error: "invalid request" });
    const peer = { id: entry.peerId, name: entry.name };
    if (!op.dry && !this.allow(`${entry.peerId}:${op.op}`, op.op === "shell" ? 30 : 20)) return reply({ ok: false, error: `too many ${op.op === "shell" ? "commands" : "messages"} from "${entry.name}" in the last hour` });
    try { return await reply({ ok: true, result: op.op === "shell" ? await this.opts.handlers.shell(peer, op) : await this.opts.handlers.send(peer, op) }); }
    catch (e) { return reply({ ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 400) }); }
  }

  private allow(key: string, perHour: number): boolean {
    const now = Date.now(), arr = (this.rate.get(key) ?? []).filter((t) => now - t < 3600_000);
    if (arr.length >= perHour) { this.rate.set(key, arr); return false; }
    arr.push(now); this.rate.set(key, arr);
    return true;
  }
  private prune() {
    const now = Date.now();
    for (const [sid, e] of this.sessions) if (now - e.at > SESSION_IDLE_MS) this.sessions.delete(sid);
    while (this.sessions.size >= MAX_SESSIONS) { const oldest = this.sessions.keys().next().value; if (!oldest) break; this.sessions.delete(oldest); }
  }
  closeAll() { this.sessions.clear(); }
}
