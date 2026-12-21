import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { acceptKeyExchange, initiateKeyExchange, isPqAnswer, isPqEnvelope, isPqOffer, type PqAnswer, type PqEnvelope, type PqOffer, type PqSession } from "../shared/pqc.ts";
import { validPeerOp, type PeerOp, type QueryOp, type ScheduleOp, type SendOp, type ShellOp } from "../shared/peerops.ts";
import { fingerprint, verifySignature, type Identity } from "./identity.ts";
import type { Logger } from "./log.ts";
import { credValid, type AccountCred, type Revocations } from "../shared/account.ts";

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
  open(to: string, body: { offer: PqOffer; sig: string; cred?: AccountCred }): Promise<{ answer: PqAnswer; sig: string; cred?: unknown }>;
  rpc(to: string, env: PqEnvelope): Promise<PqEnvelope>;
  /** One sealed frame of a stream, to another device (fire and forget: the stream's own flow control copes with a slow or missing peer). */
  frame(to: string, env: PqEnvelope): void;
};

/** One end-to-end encrypted, ordered stream of frames over an authenticated channel (daemon/tunnel.ts rides on it). */
export type StreamIO = { send(frame: unknown): Promise<void>; close(): void };
/** What a receiving device does with the frames of a stream that was opened to it. */
export type StreamHandle = { onFrame(frame: unknown): void | Promise<void>; onEnd(): void };

/** What this device does when a channel's request arrives (policy checks live there too). */
export type PeerHandlers = {
  /** A stream was opened to this device (its first frame arrived): give it somewhere to go. */
  stream(peer: { id: string; name: string }, io: StreamIO): StreamHandle;
  shell(peer: { id: string; name: string }, op: ShellOp): Promise<unknown>;
  send(peer: { id: string; name: string }, op: SendOp): Promise<unknown>;
  query(peer: { id: string; name: string }, op: QueryOp): Promise<unknown>;
  schedule(peer: { id: string; name: string }, op: ScheduleOp): Promise<unknown>;
};

export type Contact = { id: string; name: string; fingerprint: string; firstContact: boolean };

const offerText = (o: PqOffer) => `${o.mlkemPk}|${o.x25519Pk}|${o.nonce}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const openMsg = (from: string, to: string, o: PqOffer) => te.encode(`doroko-peer-v1|open|${from}|${to}|${offerText(o)}`);
const answerMsg = (from: string, to: string, o: PqOffer, a: PqAnswer) => te.encode(`doroko-peer-v1|answer|${from}|${to}|${sha(offerText(o))}|${a.sid}|${a.mlkemCt}|${a.x25519Pk}|${a.nonce}`);

export class Channel {
  constructor(private node: PeerNode, private session: PqSession, readonly contact: Contact, private idpk: string) {}
  /** Use this channel as a stream of frames (instead of one request at a time). Frames the other device sends arrive at `h`. */
  openStream(h: StreamHandle): StreamIO { return this.node.registerStream(this.session, this.contact, h); }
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
type InStream = { io: StreamIO; handle: StreamHandle; rx: Promise<void> };
type OutStream = { session: PqSession; peerId: string; handle: StreamHandle; rx: Promise<void> };

export class PeerNode {
  private sessions = new Map<string, Entry>();
  private rate = new Map<string, number[]>();
  private inStreams = new Map<string, InStream>();   // streams opened TO this device, by channel id
  private outStreams = new Map<string, OutStream>(); // streams this device opened, by channel id
  constructor(readonly opts: {
    id: string; identity: Identity; pins: PinStore; link: PeerLink; handlers: PeerHandlers; logger: Logger;
    /**
     * This device's account key state (daemon/account.ts). When given, a channel opens only between two devices that both hold a credential
     * under the same account root, for exactly the key and id they present: a device of another account, or a key the server swapped in,
     * is refused, whatever this device remembers.
     */
    account?: () => { acct: string; cred: AccountCred; revoked?: Revocations } | null;
  }) {}
  get link() { return this.opts.link; }
  /** The account key this device belongs to, or why channels are not possible yet. */
  private myAccount() {
    if (!this.opts.account) return null;
    const a = this.opts.account();
    if (!a) throw new PeerError("this device is not authorized for its owner's account key yet: authorize it in the dashboard (Account → Account key)");
    return a;
  }
  /** The other device's credential must be for this account, this device id and the key it signs with. */
  private peerOk(a: { acct: string; revoked?: Revocations } | null, cred: unknown, id: string, idpk: string) {
    return !a || (credValid(cred, a.acct, "device", a.revoked ?? null) && cred.pk === idpk && cred.dev === id);
  }
  pinIfNew(id: string, name: string, idpk: string) { if (this.opts.pins.check(id, idpk) === "new") this.opts.pins.pin(id, name, idpk); }

  // ---------- starting a channel to another device ----------
  async connect(who: { name?: string; id?: string }): Promise<Channel> {
    const { id: me, identity, pins, link } = this.opts;
    const info = await link.lookup(who);
    if (!ID.test(info.id) || info.id === me) throw new PeerError("that is this device");
    if (!/^[0-9a-f]{64}$/.test(info.idpk)) throw new PeerError(`"${info.name}" has no encryption key yet: update Doroko on it (the encrypted channel needs the newer daemon)`);
    const acct = this.myAccount();
    const state = pins.check(info.id, info.idpk);
    if (state === "changed" && !acct) throw new PeerError(`the encryption key of "${info.name}" is not the one this device remembers. Either it was reinstalled or reset, or someone is intercepting. Compare the fingerprints (doroko fingerprint on that device, doroko peers here); if it is expected, run: doroko peers forget "${info.name}"`);
    const hs = initiateKeyExchange();
    const sig = identity.sign(openMsg(me, info.id, hs.offer));
    const r = await link.open(info.id, { offer: hs.offer, sig, ...(acct ? { cred: acct.cred } : {}) });
    if (!r || !isPqAnswer(r.answer) || typeof r.sig !== "string" || !SIG.test(r.sig)) throw new PeerError("the other device sent an invalid handshake answer");
    if (!verifySignature(info.idpk, answerMsg(me, info.id, hs.offer, r.answer), r.sig)) throw new PeerError(`the handshake with "${info.name}" is not signed by its key: it was altered on the way, or the key is not that device's. Nothing was sent`);
    if (!this.peerOk(acct, r.cred, info.id, info.idpk)) throw new PeerError(`"${info.name}" is not authorized for your account key (authorize it in the dashboard: Account → Account key). Nothing was sent`);
    if (acct && state !== "same") pins.pin(info.id, info.name, info.idpk); // the account key vouches for it: a reinstalled device's new key is fine
    const session = await hs.finish(r.answer);
    return new Channel(this, session, { id: info.id, name: info.name, fingerprint: fingerprint(info.idpk), firstContact: state === "new" }, info.idpk);
  }

  // ---------- another device started a channel to this one (called from the server's relay) ----------
  async handleOpen(p: { from: string; offer: PqOffer; sig: string; cred?: unknown }): Promise<{ answer: PqAnswer; sig: string; cred?: AccountCred }> {
    const { id: me, identity, pins, link, logger } = this.opts;
    if (!ID.test(p.from) || p.from === me || !isPqOffer(p.offer) || typeof p.sig !== "string" || !SIG.test(p.sig)) throw new PeerError("invalid channel request");
    const acct = this.myAccount();
    const info = await link.lookup({ id: p.from });
    if (info.id !== p.from || !/^[0-9a-f]{64}$/.test(info.idpk)) throw new PeerError("unknown device");
    const state = pins.check(p.from, info.idpk);
    if (state === "changed" && !acct) { logger.warn(`peer channel refused: the key of "${info.name}" changed (doroko peers forget "${info.name}" if that is expected)`); throw new PeerError("your encryption key is not the one this device remembers for you"); }
    if (!verifySignature(info.idpk, openMsg(p.from, me, p.offer), p.sig)) { logger.warn(`peer channel refused: bad signature claiming to be "${info.name}"`); throw new PeerError("bad signature"); }
    if (!this.peerOk(acct, p.cred, p.from, info.idpk)) { logger.warn(`peer channel refused: "${info.name}" has no credential under this device's account key`); throw new PeerError("you are not authorized for this device's account key"); }
    if (acct ? state !== "same" : state === "new") { pins.pin(p.from, info.name, info.idpk); if (!acct) logger.warn(`peer channel: remembered the key of "${info.name}" (${fingerprint(info.idpk)}); compare it with \`doroko fingerprint\` on that device`); }
    this.prune();
    const { answer, session } = await acceptKeyExchange(p.offer);
    this.sessions.set(answer.sid, { session, peerId: p.from, name: info.name.slice(0, 64), at: Date.now() });
    return { answer, sig: identity.sign(answerMsg(p.from, me, p.offer, answer)), ...(acct ? { cred: acct.cred } : {}) };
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
    const perHour = op.op === "shell" ? 30 : op.op === "query" ? 3000 : op.op === "schedule" ? 30 : 20; // a file read is many pieces
    if (!op.dry && !this.allow(`${entry.peerId}:${op.op}`, perHour)) return reply({ ok: false, error: `too many ${op.op === "shell" ? "commands" : op.op === "query" ? "requests" : op.op === "schedule" ? "tasks" : "messages"} from "${entry.name}" in the last hour` });
    const h = this.opts.handlers;
    try { return await reply({ ok: true, result: op.op === "shell" ? await h.shell(peer, op) : op.op === "send" ? await h.send(peer, op) : op.op === "query" ? await h.query(peer, op) : await h.schedule(peer, op) }); }
    catch (e) { return reply({ ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 400) }); }
  }

  // ---------- streams: frames sealed with the channel's keys, one direction each, in order ----------
  /** A stream this device opens over a channel it made. Returns what to send frames with. */
  registerStream(session: PqSession, contact: Contact, h: StreamHandle): StreamIO {
    const { link } = this.opts;
    let tx: Promise<void> = Promise.resolve(), closed = false;
    const sid = session.sid;
    const end = () => { if (closed) return; closed = true; this.outStreams.delete(sid); try { h.onEnd(); } catch {} };
    const send = (frame: unknown) => {
      const run = async () => { if (closed) throw new PeerError("the stream is closed"); link.frame(contact.id, await session.encrypt("c", frame)); }; // seq is taken in order: one at a time
      const p = tx.then(run, run);
      tx = p.catch(() => {});
      return p;
    };
    this.outStreams.set(sid, { session, peerId: contact.id, handle: { onFrame: h.onFrame, onEnd: end }, rx: Promise.resolve() });
    return { send, close: end };
  }

  /** A stream frame arrived from the server (from `from`). It belongs either to a channel another device opened to us, or to one we opened. */
  handleFrame(from: string, env: PqEnvelope): void {
    const { logger } = this.opts;
    const out = this.outStreams.get(env.sid);
    if (out) { // a reply on a stream we opened
      if (out.peerId !== from) return;
      out.rx = out.rx.then(async () => {
        let f: unknown;
        try { f = await out.session.decrypt("s", env); } catch { // a frame that does not authenticate ends the stream (a quietly missing frame would leave a hole in the bytes)
          logger.warn("a stream frame was refused (it did not authenticate or was replayed): the stream was closed");
          out.handle.onEnd(); return;
        }
        try { await out.handle.onFrame(f); } catch (e) { logger.warn(`a stream frame could not be handled: ${(e as Error).message.slice(0, 100)}`); }
      });
      return;
    }
    const entry = this.sessions.get(env.sid);
    if (!entry || entry.peerId !== from || Date.now() - entry.at > SESSION_IDLE_MS) return; // unknown, expired, or not the device that opened it
    entry.at = Date.now();
    let st = this.inStreams.get(env.sid);
    if (!st) {
      const peer = { id: entry.peerId, name: entry.name };
      let tx: Promise<void> = Promise.resolve(), closed = false;
      const sid = env.sid;
      const send = (frame: unknown) => {
        const run = async () => { if (closed) throw new PeerError("the stream is closed"); this.opts.link.frame(entry.peerId, await entry.session.encrypt("s", frame)); };
        const p = tx.then(run, run);
        tx = p.catch(() => {});
        return p;
      };
      const io: StreamIO = { send, close: () => { closed = true; const s = this.inStreams.get(sid); this.inStreams.delete(sid); try { s?.handle.onEnd(); } catch {} } };
      st = { io, handle: this.opts.handlers.stream(peer, io), rx: Promise.resolve() };
      this.inStreams.set(env.sid, st);
    }
    const stream = st;
    stream.rx = stream.rx.then(async () => {
      let f: unknown;
      try { f = await entry.session.decrypt("c", env); } catch {
        logger.warn(`a stream frame from "${entry.name}" was refused (it did not authenticate or was replayed): the stream was closed`);
        stream.io.close(); this.sessions.delete(env.sid); return;
      }
      try { await stream.handle.onFrame(f); } catch (e) { logger.warn(`a stream frame could not be handled: ${(e as Error).message.slice(0, 100)}`); }
    });
  }

  private allow(key: string, perHour: number): boolean {
    const now = Date.now(), arr = (this.rate.get(key) ?? []).filter((t) => now - t < 3600_000);
    if (arr.length >= perHour) { this.rate.set(key, arr); return false; }
    arr.push(now); this.rate.set(key, arr);
    return true;
  }
  private prune() {
    const now = Date.now();
    for (const [sid, e] of this.sessions) if (now - e.at > SESSION_IDLE_MS) { this.sessions.delete(sid); const s = this.inStreams.get(sid); this.inStreams.delete(sid); try { s?.handle.onEnd(); } catch {} }
    while (this.sessions.size >= MAX_SESSIONS) { const oldest = this.sessions.keys().next().value; if (!oldest) break; this.sessions.delete(oldest); }
  }
  closeAll() {
    for (const s of [...this.inStreams.values()]) { try { s.handle.onEnd(); } catch {} }
    for (const s of [...this.outStreams.values()]) { try { s.handle.onEnd(); } catch {} }
    this.inStreams.clear(); this.outStreams.clear(); this.sessions.clear();
  }
}
