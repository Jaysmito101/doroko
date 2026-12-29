import { Overlay } from "./overlay.ts";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { acceptKeyExchange, initiateKeyExchange, isPqAnswer, isPqEnvelope, isPqOffer, type PqAnswer, type PqDir, type PqEnvelope, type PqOffer, type PqSession } from "../shared/pqc.ts";
import { validPeerOp, type PeerOp, type QueryOp, type ScheduleOp, type SendOp, type ShellOp, type StopOp, type ModelOp, type DeskOp, type FetchOp, type DashOp } from "../shared/peerops.ts";
import { fingerprint, verifySignature, type Identity } from "./identity.ts";
import type { Logger } from "./log.ts";
import { credValid, type AccountCred, type PqRoot, type Revocations } from "../shared/account.ts";
import { verifyPq } from "../shared/pqsig.ts";
import { NoPath, Unanswered, type PeerTransport, type Wire } from "./peerrtc.ts";
import { relayWire } from "./sealedwire.ts";
import { byName } from "./deviceinfo.ts";
import { RELAY_ID } from "../shared/relay.ts";
import { RTC_REPLAY_WIDE } from "../shared/rtcrpc.ts";
import { randomBytes } from "node:crypto";

/**
 * End-to-end encrypted, authenticated channels between two of the person's devices (agent messages, remote commands).
 *
 *   - The server relays opaque blobs and cannot read or alter them: each channel is a fresh ML-KEM-768 + X25519 key exchange (shared/pqc.ts)
 *     with AES-256-GCM, so past channels stay safe even if keys leak later.
 *   - Both ends SIGN their half of the handshake with their long-term Ed25519 identity (daemon/identity.ts), bound to both device ids, so the
 *     server cannot sit in the middle. Each device remembers the key of every device it has talked to (peers.json) and refuses a changed one,
 *     like SSH. The first contact is trust-on-first-use: compare the fingerprints (`doroko fingerprint` on each device) to be sure of it.
 *   - When the account has a post-quantum root, both ends also sign with ML-DSA-65 (shared/pqsig.ts), and an Ed25519 signature alone is refused.
 *   - One channel carries both devices' requests, whichever of them made it: each seals with its own direction's key. So a pair needs one
 *     handshake, not two.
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
  open(to: string, body: { offer: PqOffer; sig: string; pq?: string; cred?: AccountCred }): Promise<{ answer: PqAnswer; sig: string; pq?: unknown; cred?: unknown }>;
  rpc(to: string, env: PqEnvelope): Promise<PqEnvelope>;
  /** What carried the last setup to that device, when that was not the server. */
  through?(to: string): string;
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
  stop(peer: { id: string; name: string }, op: StopOp): Promise<unknown>;
  model(peer: { id: string; name: string }, op: ModelOp): Promise<unknown>;
  fetch(peer: { id: string; name: string }, op: FetchOp): Promise<unknown>;
  desk(peer: { id: string; name: string }, op: DeskOp): Promise<unknown>;
  dash(peer: { id: string; name: string }, op: DashOp): Promise<unknown>;
};

export type Contact = { id: string; name: string; fingerprint: string; firstContact: boolean };

const offerText = (o: PqOffer) => `${o.mlkemPk}|${o.x25519Pk}|${o.nonce}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const openMsg = (from: string, to: string, o: PqOffer) => te.encode(`doroko-peer-v1|open|${from}|${to}|${offerText(o)}`);
const answerMsg = (from: string, to: string, o: PqOffer, a: PqAnswer) => te.encode(`doroko-peer-v1|answer|${from}|${to}|${sha(offerText(o))}|${a.sid}|${a.mlkemCt}|${a.x25519Pk}|${a.nonce}`);

/** The wire dropped while a request was out: it can be sent again (the other device remembers request ids, so nothing runs twice). */
class Lost extends PeerError {}
const PING_MS = 8_000, DEAD_PINGS = 3, IDLE_CLOSE_MS = 120_000, CALL_MS = 170_000, ATTEMPTS = 3;
const rid = () => randomBytes(12).toString("base64url");
/** Stream frames say who opened the stream they are on: the device that made the channel ("f") or the one that answered it ("F"). */
const tagOf = (opener: PqDir) => opener === "c" ? "f" : "F";
const streamKey = (sid: string, tag: string) => tag === "f" ? sid : sid + "!";
const other = (d: PqDir): PqDir => d === "c" ? "s" : "c";

export class Channel {
  via: string[] = [];
  signaling = "Server";
  private sent = 0;
  private sample?: { ms: number; at: number };
  get latency() {
    return this.sample && performance.now() - this.sample.at < 2 * PING_MS ? this.sample.ms : null;
  }
  wire?: Wire;
  closed = false;
  private lastReceived = Date.now();
  private pending = new Map<string, { resolve: (env: PqEnvelope) => void; reject: (e: Error) => void }>();
  private lastUsed = Date.now();
  private pinger: ReturnType<typeof setInterval> | undefined;
  /** `mine`: "c" on the device that made this channel, "s" on the one that answered it. */
  constructor(private node: PeerNode, private session: PqSession, readonly contact: Contact, readonly idpk: string, readonly root?: string, readonly mine: PqDir = "c") {}
  /** The device that made the channel. */
  get dialer() { return this.mine === "c" ? this.node.opts.id : this.contact.id; }
  /** Straight to the other device (or through TURN), not carried by another device or the server. */
  get straight() { return !this.via.length && this.wire?.transport !== "Server relay"; }
  get sid() { return this.session.sid; }
  /** The WebRTC wire under this channel (daemon/peerrtc.ts): replies and stream frames come back on it; pings keep it (and the NAT path) alive. */
  attach(wire: Wire) {
    this.wire = wire;
    if (this.mine === "c" && this.root && !this.via.length) this.node.overlay.attach({ ...this.contact, idpk: this.idpk }, wire, this.root); // in the same go, so neither misses what comes first
    const entry = this.mine === "c" ? this.node.dialed(this.session, this.contact, this.idpk, this.root, wire) : undefined;
    let pending = 0;
    wire.onMessage((m) => {
      const x = m as { k?: unknown; id?: unknown; env?: unknown };
      this.lastReceived = Date.now();
      if (x.k === "o" && this.sent && x.id === this.sent) {
        const at = performance.now();
        this.sample = { ms: Math.round(at - this.sent), at };
        this.sent = 0;
      }
      if (x.k === "r" || x.k === "q" || x.k === "f" || x.k === "F") this.lastUsed = Date.now();
      if (entry) this.node.serve(entry, wire, m); // the other device's own requests, on the channel this one made
      if (x.k === "r" && typeof x.id === "string" && isPqEnvelope(x.env, MAX_ENVELOPE_CHARS)) { const p = this.pending.get(x.id); if (p) { this.pending.delete(x.id); p.resolve(x.env); } }
      else if (x.k === tagOf(this.mine) && isPqEnvelope(x.env, MAX_ENVELOPE_CHARS) && x.env.sid === this.sid) this.node.handleFrame(this.contact.id, x.env, x.k as string);
    });
    wire.onClose(() => this.lost());
    const ping = () => {
      this.sent = performance.now();
      try { wire.send({ k: "p", id: this.sent, two: 1 }); } catch { wire.close(); this.lost(); } // `two`: requests may come the other way too
    };
    this.ping = ping;
    this.pinger = setInterval(() => {
      if (!this.wire?.open) return this.lost();
      if (pending && (wire.pending ?? 0) < pending) this.lastReceived = Date.now(); // a big message is still going out: that is not silence
      pending = wire.pending ?? 0;
      if (Date.now() - this.lastReceived >= DEAD_PINGS * PING_MS) { this.wire.close(); this.lost(); return; }
      // idle, and not one to keep (or a second one to the same device): the device that made it lets it go; the next use reconnects
      if (this.mine === "c" && !(this.node.maintained(this.contact.id) && this.node.current(this)) && Date.now() - this.lastUsed > IDLE_CLOSE_MS && !this.pending.size && !this.node.hasStream(this.sid)) { this.wire.close(); return; }
      ping();
    }, PING_MS);
    this.pinger.unref?.();
    ping();
  }
  private ping = () => {};
  /** Check now: a wire that does not answer within `ms` is closed (after sleep or a network change, instead of waiting for missed pings). */
  probe(ms = 4000) {
    if (this.closed || !this.wire?.open) return;
    const at = Date.now(), left = this.wire.pending ?? 0;
    this.ping();
    setTimeout(() => { if (!this.closed && this.lastReceived < at && !(left && (this.wire?.pending ?? 0) < left)) { this.wire?.close(); this.lost(); } }, ms).unref?.();
  }
  /** Resolves once the other device answers on the wire (a relayed one says nothing by itself when it cannot work). */
  answered(ms: number): Promise<void> {
    const from = Date.now(), before = this.lastReceived;
    return new Promise((resolve, reject) => {
      const look = () => {
        if (this.lastReceived > before || this.sample) return resolve();
        if (this.closed || Date.now() - from > ms) return reject(new PeerError("the other device did not answer through the relay"));
        setTimeout(look, 50);
      };
      look();
    });
  }
  private lost() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinger);
    for (const p of this.pending.values()) p.reject(new Lost("the channel to the other device dropped"));
    this.pending.clear();
    this.node.dropChannel(this);
  }
  /** Use this channel as a stream of frames (instead of one request at a time). Frames the other device sends arrive at `h`. */
  openStream(h: StreamHandle): StreamIO { this.lastUsed = Date.now(); return this.node.registerStream(this.session, this.contact, h, this.wire, this.mine); }
  /** Remember this device's key (first contact only). Call it once the person has agreed to go ahead. */
  commit() { this.node.pinIfNew(this.contact.id, this.contact.name, this.idpk); }
  private async once<T>(op: PeerOp, id: string): Promise<T> {
    const env = await this.session.encrypt(this.mine, op);
    const back = await new Promise<PqEnvelope>((resolve, reject) => {
      if (!this.wire?.open || this.closed) return reject(new Lost("the channel to the other device is closed"));
      const t = setTimeout(() => { this.pending.delete(id); reject(new PeerError("the other device did not answer in time")); }, CALL_MS);
      this.pending.set(id, { resolve: (e) => { clearTimeout(t); resolve(e); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.lastUsed = Date.now();
      try { this.wire.send({ k: "q", id, env }); } catch { this.pending.delete(id); clearTimeout(t); reject(new Lost("the channel to the other device closed")); }
    });
    return this.decode<T>(back);
  }
  async setup<T>(link: PeerLink, op: unknown) {
    return this.decode<T>(await link.rpc(this.contact.id, await this.session.encrypt("c", op)));
  }
  /** Take the server's relay as this channel's wire: the other device agrees to it first, over the encrypted setup. */
  async relayed(link: PeerLink, id: string, pipe: import("../shared/relay.ts").RelayPipe) {
    try { await this.setup(link, { op: "relay", ch: id }); } catch (e) { pipe.close(); throw e; }
    this.attach(relayWire(pipe, this.session, this.mine));
    await this.answered(8000);
  }
  private async decode<T>(back: unknown): Promise<T> {
    if (!isPqEnvelope(back, MAX_ENVELOPE_CHARS)) throw new PeerError("the other device sent something that is not an encrypted reply");
    let res: { ok?: unknown; result?: unknown; error?: unknown };
    try { res = await this.session.decrypt(other(this.mine), back); } catch { throw new PeerError("could not decrypt the other device's reply (it was altered, or is not that device)"); }
    if (res.ok !== true) throw new PeerError(typeof res.error === "string" ? res.error.slice(0, 400) : "the other device refused");
    return res.result as T;
  }
  async call<T = unknown>(op: PeerOp): Promise<T> {
    if (this.wire) { // over the WebRTC wire; a drop reconnects and sends the same request id again
      const id = rid();
      let ch: Channel = this, last: unknown;
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        try { return await ch.once<T>(op, id); }
        catch (e) {
          if (!(e instanceof Lost)) throw e;
          last = e;
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          try { ch = await this.node.connect({ id: this.contact.id }); } catch (c) { last = c; }
        }
      }
      throw last instanceof Error ? last : new PeerError("the other device could not be reached");
    }
    return this.setup<T>(this.node.link, op); // no wire (tests): through the link
  }
}

type Entry = { idpk: string; root?: string; session: PqSession; peerId: string; name: string; at: number; wire?: Wire; /** This device's direction: "s" where it answered the channel, "c" where it made it. */ mine: PqDir };
type InStream = { io: StreamIO; handle: StreamHandle; rx: Promise<void> };
type OutStream = { theirs: PqDir; session: PqSession; peerId: string; handle: StreamHandle; rx: Promise<void> };

export class PeerNode {
  readonly overlay = new Overlay(this);
  private sessions = new Map<string, Entry>();
  private rate = new Map<string, number[]>();
  private inStreams = new Map<string, InStream>();   // streams opened TO this device, by channel id
  private outStreams = new Map<string, OutStream>(); // streams this device opened, by channel id
  private channels = new Map<string, Channel>();     // the channel to use for each other device, whichever of the two made it
  private open = new Set<Channel>();                 // every open one: two devices can call each other at the same moment
  private changes = new Set<() => void>();
  /** Told whenever a device can be reached, or no longer. */
  onChange(f: () => void) { this.changes.add(f); return () => { this.changes.delete(f); }; }
  changed() { for (const f of this.changes) try { f(); } catch { /* the rest still hear it */ } }
  private authorized(peer: { root?: string; idpk: string }) {
    if (!this.opts.account) return true;
    const state = this.opts.account();
    return !!state && peer.root === state.acct && !state.revoked?.revoked.includes(peer.idpk)
      && !state.revoked?.revoked.includes(state.cred.pk);
  }
  network() {
    return [...this.channels.values()].filter(c => !c.closed && c.wire?.open && this.authorized(c)).map(c => ({
      id: c.contact.id, name: c.contact.name, via: c.via, signaling: c.signaling,
      transport: c.via.length ? "Mesh relay" : c.wire?.transport ?? "WebRTC", ms: c.latency,
    }));
  }
  checkAuthorization() {
    for (const c of [...this.open]) if (!this.authorized(c)) c.wire?.close();
    for (const [sid, e] of this.sessions) {
      if (this.authorized(e)) continue;
      e.wire?.close();
      this.sessions.delete(sid);
    }
  }
  private targets = new Set<string>();
  maintain(ids: string[]) { this.targets = new Set(ids); }
  maintained(id: string) { return this.targets.has(id); }
  connected(id: string) {
    const c = this.channels.get(id);
    return !!c && !c.closed && !!c.wire?.open;
  }
  current(c: Channel) { return this.channels.get(c.contact.id) === c; }
  /** Whether the only way there now is through another device or the server: worth another try at a straight one now and then. */
  roundabout(id: string) { const c = this.channels.get(id); return !!c && this.connected(id) && !c.straight; }
  /** This machine woke up or changed networks: find out which wires survived, and forget how long to wait before dialing again. */
  wake() { this.backoff.clear(); for (const c of [...this.open]) c.probe(); }
  /**
   * An open channel, from either side. Where there are two to one device, both devices pick the same: a straight one before a relayed one,
   * then the one made by the device with the lower id, then the newer. The other ends by itself once idle, so nothing on it is cut off.
   */
  private adopt(ch: Channel): Channel {
    this.open.add(ch);
    this.choose(ch.contact.id);
    return this.channels.get(ch.contact.id) ?? ch;
  }
  private choose(id: string) {
    let best: Channel | undefined;
    for (const c of this.open) if (c.contact.id === id && !c.closed && c.wire?.open && this.authorized(c)
      && (!best || (c.straight !== best.straight ? c.straight : c.dialer <= best.dialer))) best = c;
    const had = this.channels.get(id);
    if (best === had) return;
    if (best) this.channels.set(id, best); else this.channels.delete(id);
    if (!best !== !had) this.changed();
  }
  private connecting = new Map<string, Promise<Channel>>();
  private backoff = new Map<string, { failures: number; until: number }>();
  private done = new Map<string, { at: number; reply: { ok: true; result: unknown } | { ok: false; error: string } }>(); // answers kept for resends
  private running = new Map<string, Promise<{ ok: true; result: unknown } | { ok: false; error: string }>>();
  constructor(readonly opts: {
    id: string; identity: Identity; pins: PinStore; link: PeerLink; handlers: PeerHandlers; logger: Logger;
    /** This device's own security log (daemon/activity.ts). */
    activity?: Pick<typeof import("./activity.ts"), "deviceIn" | "deviceRefused" | "deviceKeyChanged">;
    /**
     * This device's account key state (daemon/account.ts). When given, a channel opens only between two devices that both hold a credential
     * under the same account root, for exactly the key and id they present: a device of another account, or a key the server swapped in,
     * is refused, whatever this device remembers.
     */
    replica?: import("./replica.ts").Replica;
    account?: () => { acct: string; cred: AccountCred; revoked?: Revocations; pqRoot?: PqRoot } | null;
    /**
     * The WebRTC wire under channels (daemon/peerrtc.ts). When given, the server relays only a channel's setup: requests, replies and stream
     * frames travel device to device (or through a TURN relay), and a request relayed through the server is refused.
     */
    transport?: PeerTransport;
  }) {}
  hasStream(sid: string) { return ["f", "F"].some((t) => this.outStreams.has(streamKey(sid, t)) || this.inStreams.has(streamKey(sid, t))); }
  dropChannel(c: Channel) {
    this.open.delete(c); this.made.delete(c.sid);
    this.choose(c.contact.id);
    const key = streamKey(c.sid, tagOf(c.mine)), s = this.outStreams.get(key);
    this.outStreams.delete(key);
    try { s?.handle.onEnd(); } catch {}
  }
  private made = new Map<string, Entry>(); // channels this device made: the other device's requests on them
  dialed(session: PqSession, contact: Contact, idpk: string, root: string | undefined, wire: Wire): Entry {
    const e: Entry = { session, idpk, root, peerId: contact.id, name: contact.name, at: Date.now(), wire, mine: "c" };
    this.made.set(session.sid, e);
    wire.onClose(() => { this.made.delete(session.sid); this.endInStream(session.sid, "F"); });
    return e;
  }
  private endInStream(sid: string, tag: string) {
    const key = streamKey(sid, tag), s = this.inStreams.get(key);
    this.inStreams.delete(key);
    try { s?.handle.onEnd(); } catch {}
  }
  get link() { return this.opts.link; }
  /** The account key this device belongs to, or why channels are not possible yet. */
  private myAccount() {
    if (!this.opts.account) return null;
    const a = this.opts.account();
    if (!a) throw new PeerError("this device is not authorized for its owner's account key yet: authorize it in the dashboard (Account → Account key)");
    return a;
  }
  /**
   * The other device's credential must be for this account, this device id and the key it signs with; under a post-quantum root it also
   * names the key that must have signed this same message (`pq`).
   */
  private peerOk(a: { acct: string; revoked?: Revocations; pqRoot?: PqRoot } | null, cred: unknown, id: string, idpk: string, msg: Uint8Array, pq: unknown) {
    return !a || (credValid(cred, a.acct, "device", a.revoked ?? null, a.pqRoot?.pk ?? null) && cred.pk === idpk && cred.dev === id
      && (!a.pqRoot || verifyPq(cred.pq?.pk, msg, pq)));
  }
  /** This device's signatures over its half of a handshake, with the credential that vouches for both keys. */
  private signed(msg: Uint8Array, acct: { cred: AccountCred } | null) {
    const { identity } = this.opts;
    return { sig: identity.sign(msg), ...(acct?.cred.pq ? { pq: identity.pq.sign(msg) } : {}), ...(acct ? { cred: acct.cred } : {}) };
  }
  pinIfNew(id: string, name: string, idpk: string) { if (this.opts.pins.check(id, idpk) === "new") this.opts.pins.pin(id, name, idpk); }

  // ---------- starting a channel to another device ----------
  /** The device a person gave this name in the shared settings, unless some device goes by it already. What it is called in questions and logs stays its own name. */
  private byName(name: string): string | undefined {
    if (this.opts.pins.list().some((p) => p.name.toLowerCase() === name.toLowerCase())) return undefined;
    try { return byName(name, this.opts.replica?.settings([]) ?? []); } catch { return undefined; }
  }
  /** A channel to that device: the open one if there is one, else a new one (after a short backoff when recent attempts failed). */
  async connect(who: { name?: string; id?: string }, straight = false): Promise<Channel> {
    if (!this.opts.transport) return this.handshake(who);
    if (!who.id && who.name) { const id = this.byName(who.name); if (id) who = { id }; }
    const cached = [...this.channels.values()].find((c) => !c.closed && c.wire?.open && (c.contact.id === who.id || (!!who.name && c.contact.name.toLowerCase() === who.name.toLowerCase())));
    if (cached && this.authorized(cached) && !(straight && !cached.straight)) return cached;
    if (cached && !this.authorized(cached)) cached.wire?.close();
    const key = who.id ?? `name:${(who.name ?? "").toLowerCase()}`;
    const inflight = this.connecting.get(key);
    if (inflight) return inflight;
    const b = this.backoff.get(key);
    const p = (async () => {
      if (b && b.until > Date.now()) await new Promise((r) => setTimeout(r, b.until - Date.now()));
      return this.dial(who, straight);
    })().then((ch) => {
      if (!this.authorized(ch)) { ch.wire?.close(); throw new PeerError("device authorization changed"); }
      this.backoff.delete(key);
      this.opts.logger.info(`channel to "${ch.contact.name}": ${ch.wire?.transport ?? "WebRTC"}${ch.via.length ? ` through ${ch.via.length} other device${ch.via.length > 1 ? "s" : ""}` : ""} (set up by ${ch.signaling.toLowerCase()})`);
      return this.adopt(ch);
    });
    this.connecting.set(key, p);
    try { return await p; }
    catch (e) {
      const f = (this.backoff.get(key)?.failures ?? 0) + 1;
      this.backoff.set(key, { failures: f, until: Date.now() + Math.min(30_000, 500 * 2 ** (f - 1)) * (0.75 + Math.random() * 0.5) });
      throw e;
    } finally { this.connecting.delete(key); }
  }

  /**
   * Every way to the other device, the nearest first: set up over the local network, through devices already connected, and only then
   * through the server; and when no straight path works, carried by those devices, or by the server's relay if the owner turned it on.
   */
  private async dial(who: { name?: string; id?: string }, straight: boolean): Promise<Channel> {
    const t = this.opts.transport!, near = this.opts.account?.() ? this.overlay.find(who) : undefined, route = near?.route;
    const over = (r?: typeof route): PeerLink => ({
      ...this.link,
      lookup: async () => near!.info,
      open: (id, body) => this.overlay.signal(id, "open", body, r),
      rpc: (id, env) => this.overlay.signal(id, "rpc", env, r),
    });
    let last: unknown = new Unanswered("the other device did not answer"), path = true;
    const attempt = async (signaling: string, link: PeerLink, finish: (ch: Channel) => Promise<void>): Promise<Channel | undefined> => {
      let ch: Channel | undefined;
      try {
        ch = await this.handshake(who, link);
        ch.signaling = signaling;
        await finish(ch);
        if (signaling === "Server") ch.signaling = link.through?.(ch.contact.id) ?? signaling;
        return ch;
      } catch (e) {
        ch?.wire?.close();
        if (e instanceof NoPath) path = false; // set up fine, but no path: another way of setting it up finds the same
        if (!(e instanceof Unanswered) || last instanceof Unanswered) last = e;
      }
    };
    const rtc = (signaling: string, link: PeerLink) => !path ? undefined : attempt(signaling, link, async (ch) => {
      const ice = await t.ice().catch(() => []), o = await t.offer(ice);
      try { ch.attach(await o.finish((await ch.setup<{ sdp: string }>(link, { op: "rtc", sdp: o.sdp, ice })).sdp)); }
      catch (e) { o.cancel(); throw e; }
    });
    const got = (near?.lan && await rtc("LAN", over())) || (route && await rtc("Mesh", over(route))) || await rtc("Server", this.link)
      || (!straight && route && await attempt("Mesh", over(route), async (ch) => {
        const all = [this.opts.id, ...route.path];
        ch.via = all.slice(1, -1);
        await ch.setup(over(route), { op: "mesh", path: all });
        ch.attach(this.overlay.wire(all, ch.sid));
      }))
      || (!straight && await t.relay?.on().catch(() => false) && await attempt("Server", route ? over(route) : this.link, async (ch) => {
        const id = randomBytes(16).toString("base64url");
        await ch.relayed(route ? over(route) : this.link, id, t.relay!.open(id, ch.contact.id, true));
      }));
    if (got) return got;
    throw last;
  }

  /** The signed, account-checked key exchange that every channel starts with (relayed by the server as opaque blobs). */
  private async handshake(who: { name?: string; id?: string }, link = this.link): Promise<Channel> {
    const { id: me, pins } = this.opts;
    const info = this.overlay.named(await link.lookup(who));
    if (who.id && info.id !== who.id) throw new PeerError("unexpected device id");
    if (!ID.test(info.id) || info.id === me) throw new PeerError("that is this device");
    if (!/^[0-9a-f]{64}$/.test(info.idpk)) throw new PeerError(`"${info.name}" has no encryption key yet: update Doroko on it (the encrypted channel needs the newer daemon)`);
    const acct = this.myAccount();
    const state = pins.check(info.id, info.idpk);
    if (state === "changed" && !acct) throw new PeerError(`the encryption key of "${info.name}" is not the one this device remembers. Either it was reinstalled or reset, or someone is intercepting. Compare the fingerprints (doroko fingerprint on that device, doroko peers here); if it is expected, run: doroko peers forget "${info.name}"`);
    const hs = initiateKeyExchange();
    const r = await link.open(info.id, { offer: hs.offer, ...this.signed(openMsg(me, info.id, hs.offer), acct) });
    if (!r || !isPqAnswer(r.answer) || typeof r.sig !== "string" || !SIG.test(r.sig)) throw new PeerError("the other device sent an invalid handshake answer");
    const answered = answerMsg(me, info.id, hs.offer, r.answer);
    if (!verifySignature(info.idpk, answered, r.sig)) throw new PeerError(`the handshake with "${info.name}" is not signed by its key: it was altered on the way, or the key is not that device's. Nothing was sent`);
    if (!this.peerOk(acct, r.cred, info.id, info.idpk, answered, r.pq)) throw new PeerError(`"${info.name}" is not authorized for your account key (authorize it in the dashboard: Account → Account key). Nothing was sent`);
    if (state === "changed") this.opts.activity?.deviceKeyChanged(info.name, info.idpk);
    this.opts.activity?.deviceIn(info.idpk, info.name);
    if (acct && state !== "same") pins.pin(info.id, info.name, info.idpk); // the account key vouches for it: a reinstalled device's new key is fine
    const session = await hs.finish(r.answer);
    session.widenReplayWindow(RTC_REPLAY_WIDE);
    return new Channel(this, session, { id: info.id, name: info.name, fingerprint: fingerprint(info.idpk), firstContact: state === "new" }, info.idpk, acct?.acct);
  }

  // ---------- another device started a channel to this one (called from the server's relay) ----------
  async handleOpen(p: { from: string; offer: PqOffer; sig: string; pq?: unknown; cred?: unknown }, known?: PeerInfo): Promise<{ answer: PqAnswer; sig: string; pq?: string; cred?: AccountCred }> {
    const { id: me, pins, link, logger } = this.opts;
    if (!ID.test(p.from) || p.from === me || !isPqOffer(p.offer) || typeof p.sig !== "string" || !SIG.test(p.sig)) throw new PeerError("invalid channel request");
    const acct = this.myAccount();
    if (known && (!acct || !this.allow("mesh-open:" + p.from, 120))) throw new PeerError("mesh channel refused");
    const info = this.overlay.named(known ?? await link.lookup({ id: p.from }));
    if (info.id !== p.from || !/^[0-9a-f]{64}$/.test(info.idpk)) throw new PeerError("unknown device");
    const state = pins.check(p.from, info.idpk);
    if (state === "changed" && !acct) { this.opts.activity?.deviceRefused(info.name, "its key changed"); logger.warn(`peer channel refused: the key of "${info.name}" changed (doroko peers forget "${info.name}" if that is expected)`); throw new PeerError("your encryption key is not the one this device remembers for you"); }
    const opened = openMsg(p.from, me, p.offer);
    if (!verifySignature(info.idpk, opened, p.sig)) { this.opts.activity?.deviceRefused(info.name, "not signed by its key"); logger.warn(`peer channel refused: bad signature claiming to be "${info.name}"`); throw new PeerError("bad signature"); }
    if (!this.peerOk(acct, p.cred, p.from, info.idpk, opened, p.pq)) { this.opts.activity?.deviceRefused(info.name, "not authorized for this account key"); logger.warn(`peer channel refused: "${info.name}" has no credential under this device's account key`); throw new PeerError("you are not authorized for this device's account key"); }
    if (state === "changed") this.opts.activity?.deviceKeyChanged(info.name, info.idpk);
    this.opts.activity?.deviceIn(info.idpk, info.name);
    if (acct ? state !== "same" : state === "new") { pins.pin(p.from, info.name, info.idpk); if (!acct) logger.warn(`peer channel: remembered the key of "${info.name}" (${fingerprint(info.idpk)}); compare it with \`doroko fingerprint\` on that device`); }
    this.prune();
    const { answer, session } = await acceptKeyExchange(p.offer);
    session.widenReplayWindow(RTC_REPLAY_WIDE); // both devices' requests, replies and streams share one session, and a relayed wire seals around them: they arrive a little out of step
    this.sessions.set(answer.sid, { session, idpk: info.idpk, root: acct?.acct, peerId: p.from, name: info.name.slice(0, 64), at: Date.now(), mine: "s" });
    return { answer, ...this.signed(answerMsg(p.from, me, p.offer, answer), acct) };
  }

  /** A request on an open channel. Everything wrong BEFORE decrypting is a plain refusal; after that, answers (errors too) are encrypted. */
  async handleRpc(p: { from: string; env: PqEnvelope }, route?: string[]): Promise<PqEnvelope> {
    if (!ID.test(p.from) || !isPqEnvelope(p.env, MAX_ENVELOPE_CHARS)) throw new PeerError("invalid channel message");
    const entry = this.sessions.get(p.env.sid);
    if (!entry || Date.now() - entry.at > SESSION_IDLE_MS) { this.sessions.delete(p.env.sid); throw new PeerError("unknown or expired channel"); }
    if (!this.authorized(entry) || entry.peerId !== p.from) throw new PeerError("that channel belongs to another device");
    entry.at = Date.now();
    const inner = await entry.session.decrypt<unknown>("c", p.env); // throws on tampering or replay
    const reply = (r: { ok: true; result: unknown } | { ok: false; error: string }) => entry.session.encrypt("s", r);
    const bind = inner as { op?: unknown; path?: unknown };
    if (route && this.opts.account && !entry.wire && bind?.op === "mesh"
      && JSON.stringify(bind.path) === JSON.stringify([...route].reverse())) {
      this.attachInbound(p.env.sid, entry, this.overlay.wire(route, p.env.sid), route);
      return reply({ ok: true, result: true });
    }
    const relayId = (inner as { ch?: unknown })?.ch;
    if (bind?.op === "relay" && !entry.wire && typeof relayId === "string" && RELAY_ID.test(relayId)) { // no path for WebRTC: both sides go through the server, sealed
      const relay = this.opts.transport?.relay;
      if (!relay) return reply({ ok: false, error: "the server relay is not available here" });
      try {
        const answer = await reply({ ok: true, result: true });
        this.attachInbound(p.env.sid, entry, relayWire(relay.open(relayId, entry.peerId, true), entry.session, "s"));
        return answer;
      } catch (e) { return reply({ ok: false, error: (e as Error).message.slice(0, 200) }); }
    }
    const op = validPeerOp(inner);
    if (!op) return reply({ ok: false, error: "invalid request" });
    if (op.op === "rtc") { // the channel's wire: answered here (through the server), then everything else goes over it
      if (!this.opts.transport) return reply({ ok: false, error: "direct channels are not available here" });
      try {
        const t = this.opts.transport, a = await t.answer(op.sdp, await t.ice().catch(() => []));
        a.wire.then((w) => this.attachInbound(p.env.sid, entry, w), () => {});
        return reply({ ok: true, result: { sdp: a.sdp } });
      } catch (e) { return reply({ ok: false, error: (e as Error).message.slice(0, 200) }); }
    }
    if (this.opts.transport) return reply({ ok: false, error: "use the direct channel (update Doroko on the device that sent this)" }); // the server relays setup only
    return reply(await this.execute(entry, op));
  }

  /** What a request asks, done (policy and rate checks included). */
  private async execute(entry: Entry, op: Exclude<PeerOp, { op: "rtc" }>): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
    const reply = (r: { ok: true; result: unknown } | { ok: false; error: string }) => r;
    const peer = { id: entry.peerId, name: entry.name };
    const perHour = op.op === "shell" ? 300 : op.op === "query" ? 3000 : op.op === "desk" ? 20_000 : op.op === "dash" ? 2000 : op.op === "schedule" ? 30 : 20; // a file read is many pieces
    if (!op.dry && !this.allow(`${entry.peerId}:${op.op}`, perHour)) return reply({ ok: false, error: `too many ${op.op === "shell" ? "commands" : op.op === "query" || op.op === "dash" ? "requests" : op.op === "schedule" ? "tasks" : op.op === "stop" ? "stops" : op.op === "model" ? "model changes" : op.op === "fetch" ? "files" : "messages"} from "${entry.name}" in the last hour` });
    const h = this.opts.handlers;
    try { return reply({ ok: true, result: op.op === "shell" ? await h.shell(peer, op) : op.op === "send" ? await h.send(peer, op) : op.op === "query" ? await h.query(peer, op) : op.op === "stop" ? await h.stop(peer, op) : op.op === "model" ? await h.model(peer, op) : op.op === "fetch" ? await h.fetch(peer, op) : op.op === "desk" ? await h.desk(peer, op) : op.op === "dash" ? await h.dash(peer, op) : await h.schedule(peer, op) }); }
    catch (e) { return reply({ ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 400) }); }
  }

  /** The wire another device opened for a channel to this one: its requests and stream frames arrive here; replies go back on it. */
  private attachInbound(sid: string, entry: Entry, wire: Wire, route: string[] = []) {
    const routed = route.length > 0;
    if (this.sessions.get(sid) !== entry || !this.authorized(entry)) { wire.close(); return; }
    entry.wire = wire;
    if (!routed && entry.root) this.overlay.attach({ id: entry.peerId, name: entry.name, idpk: entry.idpk }, wire, entry.root);
    entry.at = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - entry.at >= 60_000 && !wire.pending) wire.close();
    }, 15_000);
    watchdog.unref?.();
    wire.onClose(() => { clearInterval(watchdog); if (entry.wire === wire) this.sessions.delete(sid); this.endInStream(sid, "f"); });
    let back = false; // this device's own requests go back on the same channel, once the other shows it takes them
    wire.onMessage((m) => {
      if (!back && (m as { k?: unknown; two?: unknown })?.k === "p" && (m as { two?: unknown }).two === 1 && this.authorized(entry)) {
        back = true;
        const ch = new Channel(this, entry.session, { id: entry.peerId, name: entry.name, fingerprint: fingerprint(entry.idpk), firstContact: false }, entry.idpk, entry.root, "s");
        if (routed) ch.via = route.slice(1, -1).reverse();
        ch.signaling = "Other device";
        ch.attach(wire);
        this.adopt(ch);
      }
      this.serve(entry, wire, m);
    });
  }
  /** What the other device asks on a channel, whichever of the two made it. */
  serve(entry: Entry, wire: Wire, m: unknown) {
    const sid = entry.session.sid, tag = tagOf(other(entry.mine));
    {
      const x = m as { k?: unknown; id?: unknown; env?: unknown };
      entry.at = Date.now();
      if (x.k === "p") { try { wire.send({ k: "o", id: typeof x.id === "number" ? x.id : undefined }); } catch {} return; }
      if (x.k === tag && isPqEnvelope(x.env, MAX_ENVELOPE_CHARS) && x.env.sid === sid) return this.handleFrame(entry.peerId, x.env, tag);
      if (x.k !== "q" || typeof x.id !== "string" || !/^[A-Za-z0-9_-]{8,40}$/.test(x.id) || !isPqEnvelope(x.env, MAX_ENVELOPE_CHARS) || x.env.sid !== sid) return;
      void this.serveWire(entry, wire, x.id, x.env);
    }
  }
  private async serveWire(entry: Entry, wire: Wire, id: string, env: PqEnvelope) {
    let inner: unknown;
    try { inner = await entry.session.decrypt(other(entry.mine), env); } catch { wire.close(); return; } // tampering or replay: the channel ends
    const key = `${entry.peerId}:${id}`, now = Date.now();
    for (const [k, v] of this.done) if (now - v.at > 180_000) this.done.delete(k);
    let res = this.done.get(key)?.reply;
    if (!res) {
      let run = this.running.get(key);
      if (!run) {
        const op = validPeerOp(inner);
        run = !op || op.op === "rtc" ? Promise.resolve({ ok: false as const, error: "invalid request" }) : this.execute(entry, op);
        this.running.set(key, run);
      }
      res = await run;
      this.running.delete(key);
      if (this.done.size < 500) this.done.set(key, { at: Date.now(), reply: res });
    }
    try { wire.send({ k: "r", id, env: await entry.session.encrypt(entry.mine, res) }); } catch { /* the wire dropped: the other device resends, and gets this answer */ }
  }

  // ---------- streams: frames sealed with the channel's keys, one direction each, in order ----------
  /** A stream this device opens over a channel it made. Returns what to send frames with. */
  registerStream(session: PqSession, contact: Contact, h: StreamHandle, wire?: Wire, mine: PqDir = "c"): StreamIO {
    const { link } = this.opts;
    let tx: Promise<void> = Promise.resolve(), closed = false;
    const k = tagOf(mine), sid = streamKey(session.sid, k);
    const end = () => { if (closed) return; closed = true; this.outStreams.delete(sid); try { h.onEnd(); } catch {} };
    const send = (frame: unknown) => {
      const run = async () => { // seq is taken in order: one at a time
        if (closed) throw new PeerError("the stream is closed");
        const env = await session.encrypt(mine, frame);
        if (wire) { if (!wire.open) throw new PeerError("the channel closed"); wire.send({ k, env }); } else link.frame(contact.id, env);
      };
      const p = tx.then(run, run);
      tx = p.catch(() => {});
      return p;
    };
    this.outStreams.set(sid, { session, peerId: contact.id, handle: { onFrame: h.onFrame, onEnd: end }, rx: Promise.resolve(), theirs: other(mine) });
    return { send, close: end };
  }

  /** A stream frame arrived from the server (from `from`). It belongs either to a channel another device opened to us, or to one we opened. */
  handleFrame(from: string, env: PqEnvelope, tag = "f"): void {
    const { logger } = this.opts;
    const key = streamKey(env.sid, tag), out = this.outStreams.get(key);
    if (out) { // a reply on a stream we opened
      if (out.peerId !== from) return;
      out.rx = out.rx.then(async () => {
        let f: unknown;
        try { f = await out.session.decrypt(out.theirs, env); } catch { // a frame that does not authenticate ends the stream (a quietly missing frame would leave a hole in the bytes)
          logger.warn("a stream frame was refused (it did not authenticate or was replayed): the stream was closed");
          out.handle.onEnd(); return;
        }
        try { await out.handle.onFrame(f); } catch (e) { logger.warn(`a stream frame could not be handled: ${(e as Error).message.slice(0, 100)}`); }
      });
      return;
    }
    const entry = tag === "f" ? this.sessions.get(env.sid) : this.made.get(env.sid);
    if (!entry || entry.peerId !== from || Date.now() - entry.at > SESSION_IDLE_MS) return; // unknown, expired, or not the device that opened it
    entry.at = Date.now();
    let st = this.inStreams.get(key);
    if (!st) {
      const peer = { id: entry.peerId, name: entry.name };
      let tx: Promise<void> = Promise.resolve(), closed = false;
      const send = (frame: unknown) => {
        const run = async () => {
          if (closed) throw new PeerError("the stream is closed");
          const env = await entry.session.encrypt(entry.mine, frame);
          if (entry.wire) entry.wire.send({ k: tag, env }); else if (this.opts.transport) throw new PeerError("the channel closed"); else this.opts.link.frame(entry.peerId, env);
        };
        const p = tx.then(run, run);
        tx = p.catch(() => {});
        return p;
      };
      const io: StreamIO = { send, close: () => { closed = true; this.endInStream(env.sid, tag); } };
      st = { io, handle: this.opts.handlers.stream(peer, io), rx: Promise.resolve() };
      this.inStreams.set(key, st);
    }
    const stream = st;
    stream.rx = stream.rx.then(async () => {
      let f: unknown;
      try { f = await entry.session.decrypt(other(entry.mine), env); } catch {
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
    for (const [sid, e] of this.sessions) if (now - e.at > SESSION_IDLE_MS) { this.sessions.delete(sid); e.wire?.close(); this.endInStream(sid, "f"); }
    while (this.sessions.size >= MAX_SESSIONS) { const oldest = [...this.sessions].find(([, e]) => !e.wire)?.[0]; if (!oldest) throw new PeerError("too many active channels"); this.sessions.delete(oldest); }
  }
  closeAll() {
    this.overlay.close();
    for (const c of [...this.open]) c.wire?.close();
    for (const e of this.sessions.values()) e.wire?.close();
    for (const s of [...this.inStreams.values()]) { try { s.handle.onEnd(); } catch {} }
    for (const s of [...this.outStreams.values()]) { try { s.handle.onEnd(); } catch {} }
    this.inStreams.clear(); this.outStreams.clear(); this.sessions.clear();
  }
}
