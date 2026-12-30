import { identityText } from "../shared/identity.ts";
import { accountCode, browserApprovalText, clientProofText, clientSdpText, credPqText, credId, credText, credValid, deviceSaysText, inboxText, inboxValid, isAccountCred, pqRootText, pqRootValid, revocationsText, revocationsValid, verifySig, type AccountCred, type ClientProof, type InboxRecord, type PqRoot, type PqRootKey, type Revocations } from "../shared/account.ts";
import { isPqPublic, isPqSeed, newPqSeed, pqSigner, verifyPq, type PqSigner } from "../shared/pqsig.ts";
import { generateInboxKey, isInboxPublic, open as openSealed, seal, type InboxPublic, type InboxSecret } from "../shared/sealbox.ts";
const pairingCode = () => import("../shared/pairing.ts"); // only while something is being paired
import type { PqOffer } from "../shared/pqc.ts";
import { forgetText, handoverKeys, RECOVERY_LABEL, RECOVERY_METHOD, isWrapped, newerRecovery, openHandover, parseRecoveryFile, recoveryFile, recoveryText, recoveryValid, type Handover, type RecoveryCopy, type Wrapped } from "../shared/recovery.ts";

/**
 * This browser's side of the account key (shared/account.ts).
 *
 *   - Keys are WebCrypto Ed25519 keys stored in IndexedDB as non-extractable CryptoKeys: script on this page can use them, nothing can
 *     read them out. The account root is here only in browsers the owner trusted (by creating the key, or with the recovery code).
 *   - The recovery code never leaves this browser: it decrypts the account's recovery copy (shared/recovery.ts), which this browser and
 *     every device keep. Without a trusted browser it comes from a device (`doroko account recover`) or a file the owner saved.
 *   - Which browsers and devices belong to the account is kept in browsers and on the devices, never by the server.
 *   - Every device session carries a proof: this browser's credential and its signature over that session's own key offer.
 *   - A device must present a credential under the account's root, or the session is refused (unless the owner is authorizing it).
 *   - Post-quantum signatures (shared/pqsig.ts) go beside every Ed25519 one. Browsers have no non-extractable ML-DSA keys, so those seeds are
 *     stored encrypted with a non-extractable AES key and are in this page's memory while signing; the Ed25519 half never is.
 */
type Stored = { id: "me"; client?: CryptoKey; clientPk?: string; cred?: AccountCred; root?: CryptoKey; rootPk?: string;
  /** The inbox secret (shared/sealbox.ts), encrypted with a non-extractable key of this browser; and its public half. */
  inboxWrap?: CryptoKey; inboxSealed?: { iv: ArrayBuffer; ct: ArrayBuffer }; inboxPub?: InboxPublic;
  /** The account's post-quantum root as this browser knows it (from then on required), and this browser's own post-quantum seeds, encrypted. */
  pq?: { root: PqRoot; wrap: CryptoKey; sealed: { iv: ArrayBuffer; ct: ArrayBuffer };
    /** Devices authorized before the account had that root (id -> Ed25519 key), which only the browser that turned it on may still upgrade. */
    pending?: Record<string, string> } };
type PqSeeds = { client: string; root?: string };
/** `wrapped` is missing where only the public half is known. */
export type InboxBundle = { record: InboxRecord; wrapped?: Wrapped };
export type PqBundle = { record: PqRoot; wrapped?: Wrapped };
/** The account as this browser knows it. `wrapped` and what is in `pq` and `inbox` come from the recovery copy; `onServer`: a server from before 0.5.16 still has one too. */
export type ServerKey = { pq?: PqBundle | null; rootPk: string | null; wrapped: Wrapped | null; creds: AccountCred[]; revoked: Revocations | null; inbox?: InboxBundle | null; copy?: RecoveryCopy | null; onServer?: boolean };

import type { SignedRelease } from "../shared/release.ts";
import { nostrBoard } from "../shared/board.ts";
import { firstWay, type MeetSettings } from "../shared/meet.ts";
import { FIRST_RELAYS, STATIC } from "./build.ts";
import { happened } from "./usage.ts";
import { meetSettings, saveMeet } from "./meetcopy.ts";
import { Meeting } from "../shared/meeting.ts";
import { streamCodec } from "./codec.ts";
import { saveTurnCopy, turnCopy } from "./turncopy.ts";
import { readCachedSchedule, writeCachedSchedule } from "./chats-cache.ts";
import { releaseHash, updateApprovalText, type UpdateApproval } from "../shared/updateapproval.ts";

const DB = "doroko-account", STORE = "keys";
const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: "id" }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("this browser's key storage is unavailable"));
  });
}
async function load(): Promise<Stored> {
  const db = await openDb();
  try { return await new Promise<Stored>((res, rej) => { const q = db.transaction(STORE).objectStore(STORE).get("me"); q.onsuccess = () => res((q.result as Stored) ?? { id: "me" }); q.onerror = () => rej(q.error); }); }
  finally { db.close(); }
}
async function store(s: Stored) {
  const db = await openDb();
  try { await new Promise<void>((res, rej) => { const t = db.transaction(STORE, "readwrite"); t.objectStore(STORE).put(s); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); }
  finally { db.close(); }
  cached = s;
}
let cached: Stored | undefined;
const me = async () => (cached ??= await load());

export async function ed25519Supported(): Promise<boolean> {
  try { await crypto.subtle.generateKey({ name: "Ed25519" } as any, false, ["sign", "verify"]); return true; } catch { return false; }
}
async function newKey(extractable: boolean) {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" } as any, extractable, ["sign", "verify"]) as CryptoKeyPair;
  return { priv: kp.privateKey, pk: hex(await crypto.subtle.exportKey("raw", kp.publicKey)) };
}
const sign = async (key: CryptoKey, text: string) => hex(await crypto.subtle.sign({ name: "Ed25519" } as any, key, enc.encode(text)));

/** Re-enrollment needs a fresh key if the previous one was revoked. */
async function clientKey(revoked?: Revocations | null, anew = false): Promise<{ priv: CryptoKey; pk: string }> {
  const s = await me();
  if (!anew && s.client && s.clientPk && !revoked?.revoked.includes(s.clientPk)) return { priv: s.client, pk: s.clientPk };
  const k = await newKey(false);
  await store({ ...s, client: k.priv, clientPk: k.pk, cred: undefined });
  return k;
}
const browserLabel = () => {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return `${b}${os ? ` on ${os}` : ""}`;
};
/** The account's root while it is being used: the Ed25519 key, and the post-quantum one when the account has it. */
type Root = { key: CryptoKey; pk: string; pq?: PqSigner };
/** The root's signatures over a text (a revocation list, the inbox key). */
const rootSign = async (root: Root, text: string) => ({ sig: await sign(root.key, text), ...(root.pq ? { pq: root.pq.sign(text) } : {}) });
/** A credential for a key, and for its holder's post-quantum key (required once the account signs that way). */
async function signCred(root: Root, body: Omit<AccountCred, "sig" | "acct" | "v" | "pq">, pqpk: unknown): Promise<AccountCred> {
  const full = { v: 1 as const, acct: root.pk, ...body };
  if (root.pq && !isPqPublic(pqpk)) throw new Error("The other side has no post-quantum key: update Doroko on it.");
  return { ...full, sig: await sign(root.key, credText(full)), ...(root.pq ? { pq: { pk: pqpk as string, sig: root.pq.sign(credPqText(full, pqpk as string)) } } : {}) };
}

// ---------- this browser's post-quantum keys ----------
async function protectSeeds(seeds: PqSeeds, existing?: CryptoKey) {
  const wrap = existing ?? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { wrap, sealed: { iv: iv.buffer, ct: await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrap, enc.encode(JSON.stringify(seeds))) } };
}
async function loadSeeds(s: Stored): Promise<PqSeeds | undefined> {
  if (!s.pq) return;
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(s.pq.sealed.iv) }, s.pq.wrap, s.pq.sealed.ct);
  const v = JSON.parse(new TextDecoder().decode(bytes)) as PqSeeds;
  return isPqSeed(v.client) ? v : undefined;
}
/**
 * The account's post-quantum root key, or null while it has none. What this browser already knows wins, so the server cannot take it away
 * again; one the server offers counts only when the account's Ed25519 root signed it.
 */
const pqRootFor = (s: Stored, k: Pick<ServerKey, "pq"> | null | undefined, rootPk: string): PqRootKey =>
  s.pq && s.pq.root.acct === rootPk ? s.pq.root.pk : k?.pq && pqRootValid(k.pq.record, rootPk) ? k.pq.record.pk : null;
/** This browser's signatures over a session or an approval. */
async function clientProof(s: Stored, text: string): Promise<ClientProof | undefined> {
  if (!s.cred || !s.client) return undefined;
  const seeds = s.cred.pq ? await loadSeeds(s) : undefined;
  return { cred: s.cred, sig: await sign(s.client, text), ...(seeds ? { pq: pqSigner(seeds.client).sign(text) } : {}) };
}

// ---------- the recovery code: 20 random bytes as 8 groups of 4 base32 characters ----------
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function codeFromBytes(b: Uint8Array) {
  let bits = 0, value = 0, out = "";
  for (const x of b) { value = (value << 8) | x; bits += 8; while (bits >= 5) { out += ALPHA[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  return out.match(/.{4}/g)!.join("-");
}
function bytesFromCode(code: string): Uint8Array<ArrayBuffer> {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/O/g, "0").replace(/I/g, "1");
  if (clean.length !== 32 || [...clean].some((c) => !ALPHA.includes(c))) throw new Error("That is not a recovery code (8 groups of 4 letters and digits).");
  let bits = 0, value = 0; const out: number[] = [];
  for (const c of clean) { value = (value << 5) | ALPHA.indexOf(c); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
async function wrapKeyFor(code: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>) {
  const ikm = await crypto.subtle.importKey("raw", code, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode("doroko-root-wrap-v1") }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// ---------- what the server holds ----------
type Api = <T>(path: string, method?: string, body?: unknown) => Promise<{ ok: boolean; status: number; data: T }>;
type Rpc = <T>(deviceId: string, method: string, params?: Record<string, unknown>) => Promise<T>;
type PairRpc = <T>(deviceId: string, method: "account.status" | "account.pin", params: Record<string, unknown>, expectedKey?: string) => Promise<{ result: T; idpk: string }>;
let api: Api | null = null, rpc: Rpc | null = null, pairRpc: PairRpc;
export const configureAccountKey = (a: Api, r: Rpc, p: PairRpc) => { api = a; rpc = r; pairRpc = p; };
/** Told when this browser learned something about the account that the devices may not know yet. */
let share: () => void = () => {};
export const onAccountChange = (f: () => void) => { share = f; };
let server: { at: number; v: ServerKey } | undefined;
/**
 * The account as this browser knows it. Who belongs to it (credentials) and who no longer does (revocations) is kept here and on the
 * devices, which `syncAccount` compares, and so is the recovery copy. The server only remembers, while it runs, what it was shown.
 */
export async function serverKey(fresh = false): Promise<ServerKey> {
  if (!fresh && server && Date.now() - server.at < 60_000) return server.v;
  if (STATIC) { // there is no server to ask
    const v = view(await savedRecord() ?? { rootPk: (await me()).cred?.acct ?? null, wrapped: null, creds: [], revoked: null });
    server = { at: Date.now(), v };
    return v;
  }
  let r: { ok: boolean; status: number; data: ServerKey & { /** Browsers it saw lately. */ browsers?: AccountCred[]; old?: { creds: AccountCred[]; removed: string[] } } };
  try { r = await api!("/api/account/key" + ((await savedRecord())?.moved ? "" : "?old=1")); }
  catch (e) {
    // The server is away: what this browser knows will do for opening the app and proving itself to devices (they check it themselves).
    const known = !fresh && (e as Error)?.name === "ServerAway" ? server?.v ?? await savedRecord() : undefined;
    if (!known) throw e;
    server = { at: Date.now() - 45_000, v: view(known) };
    return server.v;
  }
  if (!r.ok) throw new Error((r.data as any)?.error ?? "could not load the account key");
  const { old, browsers, ...got } = r.data;
  const kept = await learn({ ...got, onServer: !!got.wrapped, creds: [...(old?.creds ?? []), ...(Array.isArray(browsers) ? browsers.slice(0, 50) : [])] }, old ? old.removed.length ? "later" : "now" : undefined);
  const v = view(kept, got);
  server = { at: Date.now(), v };
  if (!kept.copy && got.wrapped) await adopt(v).catch(() => {}); // what an older server kept: signed, it can move to the devices
  const pq = (await me()).pq?.root;
  if (!got.pq && pq && pq.acct === got.rootPk) void api!("/api/account/key/pq", "POST", { record: pq }).catch(() => {}); // it started anew
  if (old?.removed.length) void retire(old.removed).catch(() => {}); // removed on a server from before 0.5.15, which kept no signed list of that
  if (kept.revoked && kept.revoked.seq > (got.revoked?.seq ?? 0)) void api!("/api/account/key/revocations", "POST", { revoked: kept.revoked }).catch(() => {});
  return server?.v ?? v;
}
/** `moved`: what a server from before 0.5.15 stored about browsers and devices is in here. */
type AccountRecord = ServerKey & { moved?: boolean };
/** Only the signed copy is kept with the parts the recovery code opens; `got`: what an older server has of them. */
const without = <T extends { wrapped?: Wrapped }>(b: T | null | undefined) => { if (!b) return b; const { wrapped: _, ...rest } = b; return rest; };
function view(r: AccountRecord, got?: Partial<ServerKey>): ServerKey {
  const { copy } = r;
  return { rootPk: r.rootPk, creds: r.creds, revoked: r.revoked, copy: copy ?? null, wrapped: copy?.wrapped ?? got?.wrapped ?? null,
    inbox: copy?.inbox ?? got?.inbox ?? r.inbox ?? null, pq: copy?.pq ?? got?.pq ?? r.pq ?? null, onServer: !!r.onServer };
}
/** Of two lists of removed keys: the later one, unless it lacks some of the other (then `both` has to be signed again). */
export function laterRevocations(a: Revocations | null | undefined, b: Revocations | null | undefined): { list: Revocations | null; both?: string[] } {
  if (!a || !b) return { list: a ?? b ?? null };
  const [list, other] = b.seq > a.seq ? [b, a] : [a, b];
  return other.revoked.every((pk) => list.revoked.includes(pk)) ? { list } : { list, both: [...new Set([...a.revoked, ...b.revoked])] };
}
/**
 * Add to this browser's record what checks out: everything in it was signed by the account's root, whoever passed it on. In one
 * transaction, as other tabs do the same.
 */
async function learn(k: Pick<ServerKey, "rootPk" | "creds" | "revoked"> & Partial<ServerKey>, moved?: "now" | "later"): Promise<AccountRecord> {
  const s = await me(), had = await savedRecord(), rootPk = k.rootPk;
  const mine = s.cred?.acct === rootPk ? s.cred : undefined;
  const pqRoot = rootPk ? pqRootFor(s, { pq: k.pq ?? k.copy?.pq ?? had?.pq }, rootPk) : null;
  const brought = rootPk && recoveryValid(k.copy, rootPk, pqRoot) ? k.copy : undefined;
  const known = new Set(had?.rootPk === rootPk ? had?.creds.map(credId) : []);
  const fresh = rootPk ? [...(mine ? [mine] : []), ...k.creds].filter((x) => isAccountCred(x) && !known.has(credId(x)) && credValid(x, rootPk, x.kind, null, null)) : [];
  // one signed before the account's post-quantum root still names a device that has to be upgraded; whoever uses it insists on both signatures
  const revoked = rootPk && k.revoked && revocationsValid(k.revoked, rootPk, pqRoot) ? k.revoked : null;
  const db = await openDb();
  let both: string[] | undefined;
  try {
    const out = await new Promise<AccountRecord>((res, rej) => {
      const t = db.transaction(STORE, "readwrite"), st = t.objectStore(STORE), q = st.get("server");
      let v: AccountRecord;
      q.onsuccess = () => {
        const was = q.result?.v?.rootPk === rootPk ? complete(q.result.v) : undefined, later = laterRevocations(was?.revoked, revoked), by = new Map<string, AccountCred>();
        both = later.both;
        for (const x of [...(was?.creds ?? []), ...fresh]) { const o = by.get(x.pk); if (!later.list?.revoked.includes(x.pk) && (!o || x.iat > o.iat)) by.set(x.pk, x); }
        // one from before the account's post-quantum root would not bring that back
        const copy = newerRecovery(was?.copy && (!pqRoot || was.copy.pq?.record.pk === pqRoot) ? was.copy : undefined, brought);
        v = { rootPk, wrapped: null, ...(copy ? { copy } : {}), pq: without(k.pq ?? copy?.pq ?? was?.pq), inbox: without(copy?.inbox ?? k.inbox ?? was?.inbox), creds: [...by.values()].sort((a, b) => a.iat - b.iat).slice(-500), revoked: later.list, onServer: k.onServer ?? was?.onServer ?? false, ...(moved === "now" || was?.moved ? { moved: true } : {}) };
        st.put({ id: "server", v });
      };
      t.oncomplete = () => res(v); t.onerror = t.onabort = () => rej(t.error ?? new Error("this browser's storage is unavailable"));
    });
    if (server && server.v.rootPk === rootPk) server = { at: server.at, v: view(out, server.v) };
    if (both) void mend(both).catch(() => {});
    return out;
  } finally { db.close(); }
}
/** The recovery copy, signed by the account's root: later than the one it replaces, whatever this browser's clock says. */
async function signCopy(root: Root, parts: Pick<RecoveryCopy, "wrapped" | "inbox" | "pq">, after = 0): Promise<RecoveryCopy> {
  const body = { v: 1 as const, acct: root.pk, iat: Math.max(Date.now(), after + 1), ...parts }, { sig, pq } = await rootSign(root, recoveryText(body));
  return { ...body, sig, ...(pq ? { pqsig: pq } : {}) };
}
const full = <T extends { wrapped?: Wrapped }>(b: T | null | undefined) => b && isWrapped(b.wrapped, 8192) ? b as T & { wrapped: Wrapped } : undefined;
/** What a server from before 0.5.16 stored becomes a copy like any other, in a browser that holds the account key. */
let adopting = false;
async function adopt(k: ServerKey) {
  const s = await me();
  if (adopting || !s.root || !k.rootPk || s.rootPk !== k.rootPk || !isWrapped(k.wrapped)) return;
  adopting = true;
  try {
    const pqRoot = pqRootFor(s, k, k.rootPk), seed = pqRoot ? (await loadSeeds(s))?.root : undefined;
    if (pqRoot && !seed) return;
    const pq = full(k.pq), inbox = full(k.inbox);
    const copy = await signCopy({ key: s.root, pk: k.rootPk, ...(seed ? { pq: pqSigner(seed) } : {}) }, { wrapped: k.wrapped, ...(inbox ? { inbox } : {}), ...(pq ? { pq } : {}) });
    if (!recoveryValid(copy, k.rootPk, pqRoot)) return;
    await learn({ rootPk: k.rootPk, creds: [], revoked: null, copy });
    share();
  } finally { adopting = false; }
}

/** Where the recovery copy is besides this browser: devices that said they have it, and whether it was saved as a file. */
const COPIES = "@copies";
type Copies = { iat: number; in: string[]; file?: boolean };
let noting: Promise<unknown> = Promise.resolve();
function noteCopy(iat: number, change: { dev: string; has: boolean } | { file: true }) {
  const next = noting.then(async () => {
    const had = (await readCachedSchedule<Copies>(COPIES))?.value, was: Copies = had?.iat === iat ? had : { iat, in: [] };
    await writeCachedSchedule(COPIES, "file" in change ? { ...was, file: true } : { ...was, in: [...was.in.filter((d) => d !== change.dev), ...(change.has ? [change.dev] : [])] });
  });
  noting = next.catch(() => {});
  return next;
}
export type RecoveryState = { /** This browser has it. */ here: boolean; devices: string[]; file: boolean; onServer: boolean };
export async function recoveryState(): Promise<RecoveryState> {
  const k = server?.v ?? await savedRecord().catch(() => undefined), copy = k?.copy, at = copy ? (await readCachedSchedule<Copies>(COPIES).catch(() => null))?.value : undefined;
  const now = at?.iat === copy?.iat ? at : undefined;
  return { here: !!copy, devices: now?.in ?? [], file: !!now?.file, onServer: !!k?.onServer };
}
/** The copy as a file for the owner to keep: encrypted, and of no use without the recovery code. */
export async function takeRecoveryFile(): Promise<{ name: string; text: string }> {
  const copy = (await serverKey()).copy;
  if (!copy) throw new Error("This browser has no recovery copy yet. Open Doroko while one of your devices is online.");
  await noteCopy(copy.iat, { file: true });
  return { name: `doroko-recovery-${copy.acct.slice(0, 6)}.json`, text: recoveryFile(copy) };
}
/**
 * Delete what an older server still has of this account. It cannot be undone, so the recovery code first shows that the copy kept
 * elsewhere opens, and a device has to have it.
 */
export async function forgetServerCopy(code: string): Promise<void> {
  const { root, rootPk, k } = await rootHere(), codeBytes = bytesFromCode(code);
  try {
    if (!k.copy || !(await recoveryState()).devices.length) throw new Error("None of your devices has the recovery copy yet. Open Doroko while one of them is online, then try again.");
    const own = view({ rootPk, creds: [], revoked: null, wrapped: null, copy: k.copy });
    await openRoot(own, codeBytes);
    if (own.pq) await openPqSeed(own, rootPk, root.pq?.pk ?? null, codeBytes);
  } finally { codeBytes.fill(0); }
  const r = await api!("/api/account/key/forget", "POST", { sig: await sign(root.key, forgetText(location.origin, rootPk)) });
  if (!r.ok) throw new Error((r.data as any)?.error ?? "The server did not delete it.");
  server = undefined;
}

/** An app from before 0.5.15 kept this without the credentials. */
const complete = (v: AccountRecord): AccountRecord => ({ ...v, creds: Array.isArray(v.creds) ? v.creds : [], revoked: v.revoked ?? null });
async function savedRecord(): Promise<AccountRecord | undefined> {
  const db = await openDb();
  try { return await new Promise((res, rej) => { const q = db.transaction(STORE).objectStore(STORE).get("server"); q.onsuccess = () => res(q.result?.v && complete(q.result.v)); q.onerror = () => rej(q.error); }); } catch { return; } finally { db.close(); }
}
/** Two browsers removed something at the same time: a browser that holds the account key signs one list with both. */
let mending = false;
async function mend(all: string[]) {
  if (mending || !(await me()).root) return;
  mending = true;
  try { await revoke(all); } finally { mending = false; }
}
/** Keys the old server had already turned away: once they are on the signed list, what it stored is not needed any more. */
let retiring = false;
async function retire(pks: string[]) {
  if (retiring || !(await me()).root) return; // for a browser that holds the account key; until then the server goes on refusing them
  retiring = true; // signing asks the server for the newest list, which brings this up again
  try {
    const k = await savedRecord(), left = pks.filter((pk) => !k?.revoked?.revoked.includes(pk));
    if (left.length) await revoke(left);
    if (k) await learn({ rootPk: k.rootPk, creds: [], revoked: null }, "now");
  } finally { retiring = false; }
}

/** Devices that say Doroko was removed from them: a browser that holds the account key takes their keys out of the account. */
export async function retireGone(told: { id: string; pk?: string; gone?: string; seen?: number; os?: string; arch?: string; version?: string; protocol?: number }[]) {
  const pks = told.flatMap((t) => t.pk && t.gone && verifySig(t.pk, deviceSaysText(t.id, { at: t.seen!, os: t.os!, arch: t.arch!, version: t.version!, protocol: t.protocol!, gone: true }), t.gone) ? [t.pk] : []);
  if (!pks.length || !(await me()).root) return;
  const k = await savedRecord(), left = pks.filter((pk) => !k?.revoked?.revoked.includes(pk));
  if (left.length) await revoke(left);
}

/** The account's devices as far as this browser knows, and the keys that were removed. */
export async function accountDevices(): Promise<{ devices: { id: string; name: string; pk: string }[]; removed: string[] }> {
  const k = server?.v ?? await savedRecord().catch(() => undefined), root = (await me().catch(() => undefined))?.cred?.acct;
  if (!k || k.rootPk !== root) return { devices: [], removed: [] };
  const by = new Map<string, AccountCred>();
  for (const x of k.creds) if (x.kind === "device" && !k.revoked?.revoked.includes(x.pk) && (by.get(x.dev!)?.iat ?? 0) < x.iat) by.set(x.dev!, x);
  return { devices: [...by.values()].map((x) => ({ id: x.dev!, name: x.label, pk: x.pk })), removed: k.revoked?.revoked ?? [] };
}

/** Compare what this browser knows of the account with one of its devices: each takes what it lacks. Returns whether this browser learned something. */
export async function syncAccount(dev: string): Promise<boolean> {
  const k = await serverKey();
  if (!k.rootPk || !(await me()).cred) return false;
  const seq = k.revoked?.seq ?? 0, was = new Set(k.creds.map(credId));
  const r = await rpc!<{ creds: AccountCred[]; want: string[]; seq: number; revoked?: Revocations; copyAt: number; copy?: RecoveryCopy }>(dev, "account.record", { have: [...was], seq, copyAt: k.copy?.iat ?? 0 });
  const now = await learn({ rootPk: k.rootPk, creds: Array.isArray(r.creds) ? r.creds.slice(0, 600) : [], revoked: r.revoked ?? null, copy: r.copy });
  if (now.copy) {
    const there = now.copy.iat > r.copyAt ? await rpc!<{ copyAt: number }>(dev, "account.record", { have: [...was], seq: Number.MAX_SAFE_INTEGER, copyAt: now.copy.iat, copy: now.copy }) : r;
    await noteCopy(now.copy.iat, { dev, has: there.copyAt === now.copy.iat }).catch(() => {});
  }
  const give = now.creds.filter((x) => r.want.includes(credId(x)) && was.has(credId(x)));
  for (let i = 0; i < give.length; i += 8) await rpc!(dev, "account.record", { have: [...was], seq: Number.MAX_SAFE_INTEGER, copyAt: Number.MAX_SAFE_INTEGER, add: give.slice(i, i + 8) });
  if (now.revoked && now.revoked.seq > r.seq) await rpc!(dev, "account.revoke", { revoked: now.revoked });
  return now.creds.some((x) => !was.has(credId(x))) || (now.revoked?.seq ?? 0) !== seq;
}

export type LocalState = { supported: boolean; trusted: boolean; hasRoot: boolean; clientPk?: string;
  /** Post-quantum signatures are on for the account; and the devices this browser still has to give a post-quantum credential. */
  pq: boolean; pqPending: string[] };
export async function localState(): Promise<LocalState> {
  const supported = await ed25519Supported();
  if (!supported) return { supported, trusted: false, hasRoot: false, pq: false, pqPending: [] };
  const s = await me(), k = await serverKey().catch(() => null);
  const trusted = !!(s.cred && k?.rootPk && credValid(s.cred, k.rootPk, "client", k.revoked, pqRootFor(s, k, k.rootPk)));
  const pq = !!(k?.rootPk && pqRootFor(s, k, k.rootPk));
  const hasRoot = !!(s.root && k?.rootPk && s.rootPk === k.rootPk && (!pq || (await loadSeeds(s).catch(() => undefined))?.root));
  return { supported, trusted, hasRoot, clientPk: s.clientPk, pq, pqPending: Object.keys(s.pq?.pending ?? {}) };
}

/**
 * Whether what this browser itself keeps says it is trusted, checked like above but without asking anyone. Enough to show the copies it holds while
 * the server's answer (a removal, say) is on its way; everything else is asked of the devices, which check for themselves.
 */
export async function trustedAsKept(): Promise<boolean> {
  if (!await ed25519Supported()) return false;
  const s = await me(), kept = await savedRecord(); if (!kept || !s.cred) return false;
  const k = view(kept); return !!k.rootPk && credValid(s.cred, k.rootPk, "client", k.revoked, pqRootFor(s, k, k.rootPk));
}

/** Create the account key. Returns the recovery code: shown once, never stored or sent anywhere. */
// ---------- the inbox key: notices are sealed to it on the devices (daemon/uplink.ts) ----------
/** A new inbox key for the account: its public half signed by the root, its secret encrypted with the recovery code (for other browsers). */
async function newInbox(root: Root, codeBytes: Uint8Array<ArrayBuffer>): Promise<{ bundle: Required<InboxBundle>; secret: InboxSecret; pub: InboxPublic }> {
  const k = generateInboxKey(), rootPk = root.pk;
  const body = { v: 1 as const, acct: rootPk, pub: k.pub };
  const record: InboxRecord = { ...body, ...await rootSign(root, inboxText(body)) };
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`inbox:${rootPk}`) }, await wrapKeyFor(codeBytes, salt), enc.encode(JSON.stringify(k.secret))));
  return { bundle: { record, wrapped: { salt: b64(salt), iv: b64(iv), ct: b64(ct) } }, secret: k.secret, pub: k.pub };
}
async function unwrapInbox(b: Required<InboxBundle>, rootPk: string, codeBytes: Uint8Array<ArrayBuffer>): Promise<InboxSecret> {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(b.wrapped.iv), additionalData: enc.encode(`inbox:${rootPk}`) }, await wrapKeyFor(codeBytes, unb64(b.wrapped.salt)), unb64(b.wrapped.ct));
  return JSON.parse(new TextDecoder().decode(pt)) as InboxSecret;
}
/** Keep the inbox secret in this browser, encrypted with a key that cannot be read out of it. */
async function keepInbox(secret: InboxSecret, pub: InboxPublic) {
  const s = await me();
  await store({ ...s, ...await protectInbox(secret, pub, s.inboxWrap) });
}
async function protectInbox(secret: InboxSecret, pub: InboxPublic, existing?: CryptoKey) {
  const wrap = existing ?? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrap, enc.encode(JSON.stringify(secret)));
  return { inboxWrap: wrap, inboxSealed: { iv: iv.buffer, ct }, inboxPub: pub };
}
async function loadInboxSecret(s: Stored): Promise<InboxSecret | undefined> {
  if (!s.inboxWrap || !s.inboxSealed) return;
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(s.inboxSealed.iv) }, s.inboxWrap, s.inboxSealed.ct);
  return JSON.parse(new TextDecoder().decode(bytes)) as InboxSecret;
}
/** Open a sealed notice (title and body), or null when this browser does not hold the inbox key. */
export async function openNotice(sealed: string) {
  const s = await me().catch(() => undefined);
  if (!s?.inboxWrap || !s.inboxSealed || !s.inboxPub) return null;
  try {
    const secret = await loadInboxSecret(s);
    if (!secret) return null;
    return JSON.parse(await openSealed(s.inboxPub, secret, sealed)) as Record<string, unknown>;
  } catch { return null; }
}
/** The account's inbox key record, carried to devices with sessions and authorization. */
export async function currentInbox(): Promise<InboxRecord | undefined> {
  const k = await serverKey().catch(() => null);
  return k?.rootPk && k.inbox && inboxValid(k.inbox.record, k.rootPk, pqRootFor(await me(), k, k.rootPk)) ? k.inbox.record : undefined;
}
/** The account's post-quantum root record, carried to devices the same way. */
export const currentPqRoot = async (): Promise<PqRoot | undefined> => (await me().catch(() => undefined))?.pq?.root;

/** The post-quantum root's seed encrypted with the recovery code, like the root itself. */
async function wrapPqSeed(seed: string, rootPk: string, codeBytes: Uint8Array<ArrayBuffer>): Promise<Wrapped> {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`pqroot:${rootPk}`) }, await wrapKeyFor(codeBytes, salt), enc.encode(seed)));
  return { salt: b64(salt), iv: b64(iv), ct: b64(ct) };
}
/** A new post-quantum root for the account: independent of the Ed25519 one (nothing about it can be worked out from that key), which introduces it. */
async function newPqRoot(key: CryptoKey, rootPk: string, codeBytes: Uint8Array<ArrayBuffer>) {
  const seed = newPqSeed(), signer = pqSigner(seed), body = { v: 1 as const, acct: rootPk, pk: signer.pk };
  const bundle: Required<PqBundle> = { record: { ...body, sig: await sign(key, pqRootText(body)) }, wrapped: await wrapPqSeed(seed, rootPk, codeBytes) };
  return { seed, bundle, root: { key, pk: rootPk, pq: signer } satisfies Root };
}

async function identity<T>(action: string, body: unknown = {}) {
  const r = await api!<T>("/api/identity/" + action, "POST", body);
  if (!r.ok) throw new Error((r.data as any)?.error ?? "Identity request failed");
  return r.data;
}

export async function savedIdentity() {
  return (await me()).cred?.acct;
}

/** `created`: the account is new (for the owner's own usage figures, if the server keeps any). */
async function authenticate(client: CryptoKey, cred: AccountCred, created = false) {
  server = undefined;
  if (STATIC) return; // nobody to sign in to: the devices check this browser's credential themselves
  const { nonce } = await identity<{ nonce: string }>("challenge");
  const rootPk = cred.acct;
  const sig = await sign(client, identityText(location.origin, nonce, rootPk, cred.pk));
  await identity("finish", { nonce, rootPk, cred, sig, ...(created ? { create: true } : {}) });
  server = undefined;
}

export async function resumeIdentity() {
  const s = await me();
  if (!s.cred || !s.client) throw new Error("Pair this browser or enter your recovery code.");
  await authenticate(s.client, s.cred);
}

const locatorFor = async (bytes: Uint8Array<ArrayBuffer>) => hex(await crypto.subtle.digest("SHA-256", bytes));

export async function prepareIdentity(label: string) {
  const k = await newKey(true);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", k.priv));
  const codeBytes = crypto.getRandomValues(new Uint8Array(20)), salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(k.pk) }, await wrapKeyFor(codeBytes, salt), pkcs8));
  const root = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" } as any, false, ["sign"]);
  pkcs8.fill(0);
  const pq = await newPqRoot(root, k.pk, codeBytes);
  const inbox = await newInbox(pq.root, codeBytes);
  const client = await newKey(false), seeds: PqSeeds = { client: newPqSeed(), root: pq.seed };
  const cred = await signCred(pq.root, { kind: "client", pk: client.pk, label, iat: Date.now() }, pqSigner(seeds.client).pk);
  const setup = { root, copy: await signCopy(pq.root, { wrapped: { salt: b64(salt), iv: b64(iv), ct: b64(ct) }, inbox: inbox.bundle, pq: pq.bundle }) };
  const code = codeFromBytes(codeBytes);
  codeBytes.fill(0);
  return { client, cred, setup, code, inbox, seeds };
}

export async function createAccountKey() {
  const { client, cred, setup, code, inbox, seeds } = await prepareIdentity(browserLabel());
  const pq = { root: setup.copy.pq!.record, ...await protectSeeds(seeds) };
  const protectedInbox = await protectInbox(inbox.secret, inbox.pub);
  await authenticate(client.priv, cred, true);
  happened("account.create");
  try {
    await store({ id: "me", root: setup.root, rootPk: cred.acct, client: client.priv, clientPk: client.pk, cred, pq, ...protectedInbox });
    await learn({ rootPk: cred.acct, creds: [cred], revoked: null, copy: setup.copy });
    return { code, saved: true, copy: setup.copy };
  } catch {
    return { code, saved: false, copy: setup.copy };
  }
}

/** Where a browser without the recovery copy gets it: the code `doroko account recover` printed on a device, or the text of a recovery file. */
export type RecoverySource = { device: string } | { file: string };
/** What a device handed over, which works once: kept until this page closes, for when the recovery code was mistyped. */
let handed: { id: string; h: Handover } | undefined;
async function fetched(from: RecoverySource): Promise<Handover> {
  if ("file" in from) return { copy: parseRecoveryFile(from.file) };
  const { id, meet } = await handoverKeys(from.device);
  if (STATIC && !meet) throw new Error("That code is for a browser that uses a Doroko server. On the device, run: doroko account recover --relays");
  if (handed?.id === id) return handed.h;
  // A long code means the device waits on the public relays too. Only there does this browser, which knows of no others, look for it.
  const relays = meet ? new Meeting({ secret: meet, boards: FIRST_RELAYS.map((url) => nostrBoard(url)), codec: streamCodec }) : undefined, by = hex(crypto.getRandomValues(new Uint8Array(16)));
  try {
    const { value } = await firstWay<{ sealed: string }>([
      ...(relays ? [() => relays.ask<{ sealed: string }>(RECOVERY_LABEL, RECOVERY_METHOD, { by }, 15_000)] : []),
      ...(STATIC ? [] : [async () => ({ value: await identity<{ sealed: string }>("handover", { id }), via: { by: "server" as const } })]),
    ]);
    handed = { id, h: await openHandover(from.device, value.sealed) };
  } finally { relays?.close(); }
  return handed.h;
}
/** Without a source and signed out: only a server from before 0.5.16 may have the copy, under the recovery code's hash. */
async function legacyRecovery(codeBytes: Uint8Array<ArrayBuffer>): Promise<ServerKey> {
  if (STATIC) throw new Error("Your devices keep the recovery copy. Get it from one of them, or from your recovery file.");
  const r = await api!<ServerKey & { error?: string }>("/api/identity/recover", "POST", { locator: await locatorFor(codeBytes) });
  if (r.status === 404) throw new Error("Your devices keep the recovery copy, not this server. Get it from one of them, or from your recovery file.");
  if (!r.ok) throw new Error(r.data?.error ?? "Could not ask the server.");
  return { ...r.data, creds: [] };
}
/** Trust this browser with the recovery code: it decrypts the root here, keeps it (non-extractable) and signs this browser's credential. */
export async function trustWithRecoveryCode(code: string, signedOut = false, from?: RecoverySource): Promise<void> {
  const codeBytes = bytesFromCode(code), h = from && await fetched(from);
  const known = signedOut ? undefined : await serverKey(true);
  if (h && known && h.copy.acct !== known.rootPk) throw new Error("That is the recovery copy of another account.");
  const k: ServerKey = h ? view({ rootPk: h.copy.acct, wrapped: null, creds: [], revoked: laterRevocations(h.revoked, known?.revoked).list, copy: h.copy }) : known ?? await legacyRecovery(codeBytes);
  if (!k.rootPk) throw new Error("This account has no account key yet.");
  const rootPk = k.rootPk;
  let root: Root, pqSeed: string | undefined;
  try {
    const key = await openRoot(k, codeBytes);
    if (k.pq || known?.pq || (await me()).pq?.root.acct === rootPk) {
      pqSeed = await openPqSeed(k, rootPk, pqRootFor(await me(), known?.pq ? known : k, rootPk), codeBytes);
      root = { key, pk: rootPk, pq: pqSigner(pqSeed) };
    } else root = { key, pk: rootPk };
  } catch (e) { codeBytes.fill(0); throw e; }
  await trustHere(root, k.pq && pqSeed ? { record: k.pq.record, seed: pqSeed } : undefined, k.revoked, signedOut);
  handed = undefined;
  if (h?.ice) await saveTurnCopy(h.ice).catch(() => {}); // so it can reach a device that needs a relay
  if (h?.meet) await saveMeet(h.meet).catch(() => {}); // and find them without the server; which there are, it hears from the first one
  if (h?.devices?.length) await writeCachedSchedule("@told", h.devices.map((d) => ({ id: d.id, pk: d.pk, own: d.name, favorite: false })));
  if (k.copy) await learn({ rootPk, creds: [], revoked: k.revoked, copy: k.copy });
  else await adopt(k);
  const pqRoot = root.pq?.pk ?? null, inboxed = full(k.inbox);
  try { // the inbox key: this browser can read notices too (an account made before inbox keys gets one now)
    if (inboxed && inboxValid(inboxed.record, rootPk, pqRoot)) await keepInbox(await unwrapInbox(inboxed, rootPk, codeBytes), inboxed.record.pub);
    else if (!k.inbox && k.wrapped) {
      const inbox = await newInbox(root, codeBytes), pq = full(k.pq);
      await learn({ rootPk, creds: [], revoked: null, copy: await signCopy(root, { wrapped: k.wrapped, inbox: inbox.bundle, ...(pq ? { pq } : {}) }, (await savedRecord())?.copy?.iat) });
      await keepInbox(inbox.secret, inbox.pub);
      share();
    }
  } finally { codeBytes.fill(0); server = undefined; }
}

/** The account's Ed25519 root, decrypted with the recovery code and kept non-extractable. */
async function openRoot(k: ServerKey, codeBytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (!k.rootPk || !k.wrapped) throw new Error("This browser has no recovery copy yet. Open Doroko while one of your devices is online, or get the copy from a device or your recovery file.");
  let pkcs8: Uint8Array<ArrayBuffer>;
  try {
    pkcs8 = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(k.wrapped.iv), additionalData: enc.encode(k.rootPk) }, await wrapKeyFor(codeBytes, unb64(k.wrapped.salt)), unb64(k.wrapped.ct)));
  } catch { throw new Error("That recovery code does not open this account's key."); }
  const root = await crypto.subtle.importKey("pkcs8", pkcs8 as Uint8Array<ArrayBuffer>, { name: "Ed25519" } as any, false, ["sign"]);
  pkcs8.fill(0);
  const probe = await sign(root, "doroko-probe"); // the decrypted key must be the account's root, not something the server swapped in
  if (!verifySig(k.rootPk, "doroko-probe", probe)) throw new Error("The stored key does not match the account's public key; it was not used.");
  return root;
}
/** The post-quantum root's seed, the same way. It must be the seed of the root this account is known to have. */
async function openPqSeed(k: ServerKey, rootPk: string, expected: PqRootKey, codeBytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (expected && k.wrapped && !k.pq?.wrapped) throw new Error("That recovery copy is from before post-quantum signatures were turned on, so it cannot bring this account back. Get a newer one from a device: doroko account recover.");
  if (!k.pq?.wrapped || !expected || k.pq.record.pk !== expected || !pqRootValid(k.pq.record, rootPk)) throw new Error("The account's post-quantum key is missing or not signed by the account key; nothing was changed.");
  let seed: string;
  try {
    const { salt, iv, ct } = k.pq.wrapped;
    seed = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(`pqroot:${rootPk}`) }, await wrapKeyFor(codeBytes, unb64(salt)), unb64(ct)));
  } catch { throw new Error("That recovery code does not open this account's post-quantum key."); }
  if (!isPqSeed(seed) || pqSigner(seed).pk !== expected) throw new Error("The stored post-quantum key does not match the account; it was not used.");
  return seed;
}

async function trustHere(root: Root, pq: { record: PqRoot; seed: string } | undefined, revoked?: Revocations | null, login = false) {
  const c = await clientKey(revoked, login), client = newPqSeed(), pending = (await me()).pq?.pending;
  const cred = await signCred(root, { kind: "client", pk: c.pk, label: browserLabel().slice(0, 64), iat: Date.now() }, pqSigner(client).pk);
  const kept = pq ? { pq: { root: pq.record, ...await protectSeeds({ client, root: pq.seed }), ...(pending ? { pending } : {}) } } : {};
  if (login) await authenticate(c.priv, cred);
  await store({ id: "me", client: c.priv, clientPk: c.pk, root: root.key, rootPk: root.pk, cred, ...kept });
  server = undefined;
  await publishCredential(cred);
}

// ---------- turning on post-quantum signatures for an account from before them ----------
/**
 * Give the account a post-quantum root. It takes the recovery code because the new key has to be recoverable with it too. Everything the
 * account's root signed that still counts is signed again. Afterwards other browsers have to be approved again (their credentials name no
 * post-quantum key), and the devices listed now get their new credential from this browser: see `upgradeDevice`.
 */
export async function enablePostQuantum(code: string): Promise<void> {
  const codeBytes = bytesFromCode(code);
  try {
    const k = await serverKey(true), before = await me(), rootPk = k.rootPk;
    if (!rootPk || k.pq || before.pq) throw new Error("This account already has post-quantum signatures.");
    if (!before.client || !before.cred || !credValid(before.cred, rootPk, "client", k.revoked, null)) throw new Error("Trust this browser first.");
    const key = await openRoot(k, codeBytes);
    const { seed, bundle, root } = await newPqRoot(key, rootPk, codeBytes);
    const seeds: PqSeeds = { client: newPqSeed(), root: seed };
    const cred = await signCred(root, { kind: "client", pk: before.cred.pk, label: before.cred.label, iat: Date.now() }, pqSigner(seeds.client).pk);
    let inbox: InboxRecord | undefined, revoked: Revocations | undefined;
    if (k.inbox) {
      if (!inboxValid(k.inbox.record, rootPk, null)) throw new Error("The stored inbox key is not signed by the account key; nothing was changed.");
      const body = { v: 1 as const, acct: rootPk, pub: k.inbox.record.pub };
      inbox = { ...body, ...await rootSign(root, inboxText(body)) };
    }
    if (k.revoked) {
      const body = { v: 1 as const, acct: rootPk, seq: k.revoked.seq + 1, revoked: k.revoked.revoked };
      revoked = { ...body, ...await rootSign(root, revocationsText(body)) };
    }
    const gone = new Set(k.revoked?.revoked ?? []);
    const pending = Object.fromEntries(k.creds.filter((c) => !gone.has(c.pk) && credValid(c, rootPk, "device", k.revoked, null)).map((c) => [c.dev!, c.pk]));
    // Kept here before the server switches over: the other way round, a failed save would leave no browser able to upgrade the devices.
    await store({ ...before, root: key, rootPk, cred, pq: { root: bundle.record, ...await protectSeeds(seeds), pending } });
    const inboxed = full(k.inbox);
    const copy = await signCopy(root, { wrapped: k.wrapped!, pq: bundle, ...(inbox && inboxed ? { inbox: { record: inbox, wrapped: inboxed.wrapped } } : {}) }, k.copy?.iat);
    const r = await api!("/api/account/key/pq", "POST", { record: bundle.record });
    if (!r.ok) { await store(before); throw new Error((r.data as any)?.error ?? "Could not turn on post-quantum signatures."); }
    await learn({ rootPk, creds: [cred], revoked: revoked ?? null, copy });
    if (revoked) void api!("/api/account/key/revocations", "POST", { revoked }).catch(() => {});
    server = undefined;
    share(); // the devices that are online take the new copy: an older one does not bring the post-quantum key back
  } finally { codeBytes.fill(0); server = undefined; }
}

const upgrading = new Map<string, Promise<boolean>>();
/**
 * Replace a device's Ed25519-only credential with one that also names its post-quantum key. Only for a device that was authorized when this
 * browser turned them on, presenting the same key: anything else must be authorized again on the device itself. False when there is nothing to do.
 */
export function upgradeDevice(deviceId: string): Promise<boolean> {
  const running = upgrading.get(deviceId);
  if (running) return running;
  const p = (async () => {
    const known = (await me()).pq?.pending?.[deviceId];
    if (!known) return false;
    const { root, k } = await rootHere();
    const { result: st } = await pairRpc<{ acct: string | null; cred?: unknown; pqpk?: unknown }>(deviceId, "account.status", {}, known);
    if (st.acct !== root.pk || !credValid(st.cred, root.pk, "device", k.revoked, null) || st.cred.pk !== known || st.cred.dev !== deviceId) throw new Error("The device credential is invalid or revoked.");
    const cred = await signCred(root, { kind: "device", pk: known, dev: deviceId, label: st.cred.label, iat: Date.now() }, st.pqpk);
    await pairRpc(deviceId, "account.pin", { cred, revoked: k.revoked ?? undefined, inbox: await currentInbox(), pqRoot: await currentPqRoot() }, known);
    await publishCredential(cred);
    const s = await me();
    if (s.pq?.pending) { const { [deviceId]: _done, ...pending } = s.pq.pending; await store({ ...s, pq: { ...s.pq, pending } }); }
    return true;
  })().finally(() => upgrading.delete(deviceId));
  upgrading.set(deviceId, p);
  return p;
}

/** Forget the account key in this browser (the account keeps it; this browser can be trusted again with the recovery code). */
export async function forgetHere() { const s = await me(); await store({ id: "me", client: s.client, clientPk: s.clientPk }); } // the inbox key goes too

async function rootHere(): Promise<{ root: Root; rootPk: string; k: ServerKey }> {
  // with the server away, what this browser knows is enough: the devices and the server check what comes of it
  const s = await me(), k = await serverKey(true).catch((e) => { if ((e as Error)?.name === "ServerAway") return serverKey(); throw e; });
  if (!s.root || !s.rootPk || s.rootPk !== k.rootPk) throw new Error("This browser does not hold the account key. Trust it with your recovery code first.");
  if (!pqRootFor(s, k, s.rootPk)) return { root: { key: s.root, pk: s.rootPk }, rootPk: s.rootPk, k };
  const seed = (await loadSeeds(s))?.root;
  if (!seed) throw new Error("This browser does not hold the account's post-quantum key. Enter your recovery code first.");
  return { root: { key: s.root, pk: s.rootPk, pq: pqSigner(seed) }, rootPk: s.rootPk, k };
}

/** Keep a credential in this browser's record; the devices hear of it from here, and from the browser or device it is for. */
async function publishCredential(cred: AccountCred) {
  await learn({ rootPk: cred.acct, creds: [cred], revoked: null });
  share();
}

/**
 * Revoke credentials (a lost browser, a device given away). The new list stays in this browser and goes to the server, which closes their
 * connections; devices learn it now (`pushRevocations`, for those online) or from any browser or device that has it.
 */
export async function revoke(pks: string[]): Promise<Revocations> {
  const { root, rootPk, k } = await rootHere();
  const body = { v: 1 as const, acct: rootPk, seq: (k.revoked?.seq ?? 0) + 1, revoked: [...new Set([...(k.revoked?.revoked ?? []), ...pks])] };
  const revoked: Revocations = { ...body, ...await rootSign(root, revocationsText(body)) };
  await learn({ rootPk, creds: [], revoked });
  await api!("/api/account/key/revocations", "POST", { revoked }).catch(() => {}); // away: it gets the list when this browser connects again
  server = undefined;
  share();
  return revoked;
}

/** This account's code for devices (`doroko account trust <code>`, or DOROKO_ACCOUNT in the install command), from this browser's own key. */
export async function myAccountCode(): Promise<string | null> {
  const s = await me().catch(() => undefined);
  const root = s?.rootPk ?? s?.cred?.acct;
  return root ? accountCode(root, s?.pq?.root.pk ?? null) : null;
}

export type PairStep =
  | { step: "trust"; code: string }
  | { step: "authorized"; idpk: string }
  | { step: "confirm"; finish: (code: string) => Promise<string> };

/**
 * Authorize a device, checked from both sides: the device must have been told this account on the device itself (by the install command or
 * `doroko account trust`), and the person enters the pairing code shown on that device before the browser signs its credential.
 */
export async function pairDevice(deviceId: string, name: string, meet?: MeetSettings): Promise<PairStep> {
  const { root, rootPk, k } = await rootHere(), pqRoot = root.pq?.pk ?? null;
  const { result: st, idpk } = await pairRpc<{ acct: string | null; expect?: string | null; cred?: unknown; pqpk?: unknown }>(deviceId, "account.status", {});
  if (st.acct && st.acct !== rootPk) throw new Error(`${name} belongs to another account key. To move it, run doroko account reset on that device.`);
  if (st.acct === rootPk) {
    if ((await me()).pq?.pending?.[deviceId] === idpk && await upgradeDevice(deviceId)) return { step: "authorized", idpk };
    if (pqRoot && credValid(st.cred, rootPk, "device", k.revoked, null) && !credValid(st.cred, rootPk, "device", k.revoked, pqRoot)) {
      throw new Error(`${name} was authorized before post-quantum signatures were turned on. Open Doroko in the browser that turned them on, or run doroko account reset on that device and authorize it again.`);
    }
    if (!credValid(st.cred, rootPk, "device", k.revoked, pqRoot) || st.cred.pk !== idpk || st.cred.dev !== deviceId) {
      throw new Error("The device credential is invalid or revoked.");
    }
    const cred = st.cred;
    if (!k.creds.some((c) => c.sig === cred.sig && c.pq?.sig === cred.pq?.sig)) await publishCredential(cred);
    return { step: "authorized", idpk };
  }
  if (st.expect !== rootPk) return { step: "trust", code: accountCode(rootPk, pqRoot) };
  return {
    step: "confirm",
    finish: async (code) => {
      const { startPair, deviceContext } = await pairingCode();
      const check = startPair(code, deviceContext(rootPk, deviceId, idpk));
      const { result } = await pairRpc<{ proof?: string }>(deviceId, "account.status", { challenge: check.challenge }, idpk);
      if (!check.verify(result.proof)) throw new Error("Could not verify this device. Update Doroko and run doroko account for a fresh code.");
      const current = await rootHere();
      if (current.rootPk !== rootPk) throw new Error("The account key changed. Start pairing again.");
      if (current.k.revoked?.revoked.includes(idpk)) throw new Error("This device key was revoked.");
      const cred = await signCred(current.root, { kind: "device", pk: idpk, dev: deviceId, label: name.slice(0, 64).replace(/[\x00-\x1f\x7f|]/g, " "), iat: Date.now() }, st.pqpk);
      const inbox = await currentInbox(), pqRecord = await currentPqRoot(), found = meet ?? await meetSettings(); // how it finds the others
      const alone = !current.k.creds.some((c) => c.kind === "device" && c.dev !== deviceId && !current.k.revoked?.revoked.includes(c.pk));

      await pairRpc(deviceId, "account.pin", { cred, revoked: current.k.revoked ?? undefined, inbox, pqRoot: pqRecord, ...(found ? { meet: found, alone } : {}) }, idpk);
      await publishCredential(cred);
      // a device that was added again has a new key: the old one is of no use to anyone
      const before = current.k.creds.filter((c) => c.kind === "device" && c.dev === deviceId && c.pk !== idpk).map((c) => c.pk);
      if (before.length) await revoke(before).catch(() => {});
      return idpk;
    },
  };
}

/** Tell online devices about a revocation now (the others learn it from the next trusted browser that opens a session with them). */
export async function pushRevocations(revoked: Revocations, devices: string[]) {
  const results = await Promise.allSettled(devices.map((d) => rpc!(d, "account.revoke", { revoked })));
  return results.filter((r) => r.status === "fulfilled").length;
}
/** The newest revocation list, carried along when opening a session (a device that was offline learns it this way). */
export async function currentRevocations(): Promise<Revocations | undefined> {
  return (await serverKey().catch(() => null))?.revoked ?? undefined;
}

// ---------- sessions ----------
/** This browser's proof for one device session (none until it is trusted). */
export async function proofFor(deviceId: string, scope: string, offer: Pick<PqOffer, "mlkemPk" | "x25519Pk" | "nonce">): Promise<ClientProof | undefined> {
  const s = await me().catch(() => undefined);
  return s && clientProof(s, clientProofText(deviceId, scope, offer));
}
export async function proofForSdp(deviceId: string, scope: string, sdp: string): Promise<ClientProof | undefined> {
  const s = await me().catch(() => undefined);
  if (!s?.cred || !s.client) return undefined;
  const h = hex(await crypto.subtle.digest("SHA-256", enc.encode(sdp)));
  return clientProof(s, clientSdpText(deviceId, scope, h));
}

/** This browser's signed yes to installing exactly this release on this device (shared/updateapproval.ts). */
export async function approveUpdate(deviceId: string, signed: SignedRelease, cliRequest?: string): Promise<UpdateApproval> {
  const s = await me().catch(() => undefined);
  const a = { v: 1 as const, dev: deviceId, version: signed.manifest.version, release: releaseHash(signed), iat: Date.now() };
  const client = s && await clientProof(s, updateApprovalText(a, cliRequest));
  if (!client) throw new Error("Trust this browser in Account first: updates need approval from a trusted browser.");
  return { ...a, client };
}

/**
 * After the device proved its identity key: is it one of this account's devices? Throws when not. The account key is required. When the account
 * has a post-quantum root, the device must also have signed the handshake (`text`) with the post-quantum key its credential names (`pq`).
 */
export async function checkDeviceAccount(deviceId: string, idpk: string | undefined, cred: unknown, text: string, pq: unknown) {
  if (!api) return false; // unit tests of the handshake alone
  const s = await me();
  const k = await serverKey().catch(() => null);
  const rootPk = s.cred?.acct;
  if (!rootPk || !k || rootPk !== k.rootPk || !credValid(s.cred, rootPk, "client", k.revoked, pqRootFor(s, k, rootPk))) throw new Error("Trust this browser for your account key to reach devices.");
  const pqRoot = pqRootFor(s, k, rootPk);
  if (pqRoot && idpk && s.pq?.pending?.[deviceId] === idpk && credValid(cred, rootPk, "device", k.revoked, null) && cred.pk === idpk && cred.dev === deviceId) {
    // authorized before this browser turned post-quantum signatures on: still used, and upgraded now
    if (!cred.pq) { void upgradeDevice(deviceId).catch(() => { /* tried again at the next session, or from Account */ }); return true; }
  }
  if (pqRoot && credValid(cred, rootPk, "device", k.revoked, null) && !cred.pq)
    throw new Error("This device has no post-quantum signature yet, so it was not used. Open Doroko once in the browser that turned them on; or run `doroko account reset` on the device and authorize it again.");
  if (!idpk || !credValid(cred, rootPk, "device", k.revoked, pqRoot) || (pqRoot && !verifyPq(cred.pq?.pk, text, pq)) || cred.pk !== idpk || cred.dev !== deviceId)
    throw new Error("This device is not authorized for your account key (or belongs to another account), so it was not used. Authorize it in Account → Account key; if it was authorized before, check it with `doroko account` on the device.");
  return true;
}

// ---------- trusting a new browser from one already trusted (server/pair.ts is only the mailbox) ----------
export type ApprovalRequest = { id: string; pk: string; pqpk: string; box: InboxPublic; label: string; at: number };
const isApprovalRequest = (v: unknown): v is ApprovalRequest => {
  const p = v as Partial<ApprovalRequest> | null;
  return !!p && typeof p.id === "string" && /^[0-9a-f]{32}$/.test(p.id) &&
    typeof p.pk === "string" && /^[0-9a-f]{64}$/.test(p.pk) && isPqPublic(p.pqpk) && isInboxPublic(p.box) &&
    typeof p.label === "string" && p.label.length <= 64 && Number.isSafeInteger(p.at);
};

/**
 * The new browser keeps its one-time decryption key in memory until the request ends. The owner enters the verification code in the
 * approving browser, which signs a credential and seals it with the inbox key to this request.
 */
export async function requestApproval(signal: AbortSignal, invitedRoot?: string): Promise<{ code: string; done: Promise<void> }> {
  const k = invitedRoot ? { rootPk: invitedRoot, revoked: null } : await serverKey(true);
  if (!k.rootPk) throw new Error("Missing identity.");
  const rootPk = k.rootPk, client = invitedRoot ? await newKey(false) : await clientKey(k.revoked), box = generateInboxKey();
  const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
  const pqSeed = newPqSeed(), pqpk = pqSigner(pqSeed).pk;
  const pair: Api = (path, method, body) => invitedRoot
    ? api!(path.replace("/account/pair/", "/identity/"), method, { ...body as object, rootPk, secret })
    : api!(path, method, body);
  signal.throwIfAborted();
  const label = browserLabel().slice(0, 64);
  const r = await pair<{ id?: string; error?: string }>("/api/account/pair/request", "POST", { pk: client.pk, pqpk, box: box.pub, label });
  if (!r.ok || !r.data.id || !/^[0-9a-f]{32}$/.test(r.data.id)) throw new Error(r.data?.error ?? "Could not ask for approval.");
  const { newPairCode, respondPair, browserContext } = await pairingCode();
  const id = r.data.id, code = newPairCode();
  let responded = false;
  const done = (async () => {
    try {
      for (const until = Date.now() + 10 * 60_000; Date.now() < until;) {
        signal.throwIfAborted();
        await new Promise((res) => setTimeout(res, 2000));
        signal.throwIfAborted();
        const st = await pair<{ challenge?: string; answer?: string | null; error?: string }>("/api/account/pair/status", "POST", { id }).catch(() => null);
        signal.throwIfAborted();
        if (!st || st.status >= 500) continue;
        if (!st.ok) throw new Error(st.data?.error ?? "The request expired.");
        if (!responded && st.data.challenge) {
          responded = true;
          const proof = respondPair(code, browserContext(rootPk, id, client.pk, pqpk, box.pub, label), st.data.challenge);
          const sent = await pair("/api/account/pair/proof", "POST", { id, proof });
          if (!sent.ok) throw new Error("Could not verify pairing. Start a new request.");
        }
        if (!st.data.answer) continue;
        const v = JSON.parse(await openSealed(box.pub, box.secret, st.data.answer)) as {
          id?: string; cred?: unknown; revoked?: Revocations; pqRoot?: unknown; ice?: unknown; copy?: RecoveryCopy; inbox?: { secret: InboxSecret; record: InboxRecord };
        };
        const fresh = invitedRoot ? null : await serverKey(true);
        // the post-quantum root the approving browser holds, which must be the one this browser already knows of
        const pqRecord = pqRootValid(v.pqRoot, rootPk) ? v.pqRoot : undefined, pqRoot = pqRecord?.pk ?? null;
        if (v.id !== id || (fresh && rootPk !== fresh.rootPk) || pqRoot !== (pqRootFor(await me(), fresh, rootPk) ?? pqRoot)
          || !credValid(v.cred, rootPk, "client", fresh?.revoked, pqRoot) || v.cred.pk !== client.pk || (pqRoot && v.cred.pq?.pk !== pqpk)) {
          throw new Error("The approval does not match this browser or account.");
        }
        let inbox = {};
        if (v.inbox) {
          const { record, secret } = v.inbox;
          if (!inboxValid(record, rootPk, pqRoot) || (fresh?.inbox && fresh.inbox.record.sig !== record.sig)) throw new Error("The approval contains an invalid inbox key.");
          // Check that the transferred secret opens messages for the signed public key before saving it.
          const probe = "doroko-browser-inbox-check";
          if (await openSealed(record.pub, secret, await seal(record.pub, probe)) !== probe) throw new Error("The inbox key could not be verified.");
          inbox = await protectInbox(secret, record.pub);
        }
        signal.throwIfAborted();
        const s = await me();
        if (!invitedRoot && s.clientPk !== client.pk) throw new Error("This browser's key changed. Start a new request.");
        if (invitedRoot) await authenticate(client.priv, v.cred);
        signal.throwIfAborted();
        const pq = pqRecord ? { pq: { root: pqRecord, ...await protectSeeds({ client: pqSeed }) } } : {};
        if (s.root && s.rootPk === rootPk && !pqRecord) await store({ ...s, client: client.priv, clientPk: client.pk, cred: v.cred, ...inbox });
        else await store({ id: "me", client: client.priv, clientPk: client.pk, cred: v.cred, ...pq, ...inbox });
        server = undefined;
        await learn({ rootPk, creds: [v.cred], revoked: v.revoked ?? null, copy: v.copy });
        await saveTurnCopy(v.ice); // so it can reach a device that needs a relay
        return;
      }
      throw new Error("The request expired. Start a new one.");
    } finally {
      void pair("/api/account/pair/cancel", "POST", { id }).catch(() => {});
    }
  })();
  return { code, done };
}

export async function pendingApprovals(): Promise<ApprovalRequest[]> {
  if (STATIC) return [];
  const s = await me();
  if (!s.root || !s.rootPk) return [];
  const r = await api!<ApprovalRequest[]>("/api/account/pair/requests");
  if (!r.ok) throw new Error("Could not load browser requests.");
  return Array.isArray(r.data) ? r.data.filter(isApprovalRequest) : [];
}

export async function approveBrowser(req: ApprovalRequest, code: string, signal: AbortSignal) {
  const { root, rootPk, k } = await rootHere();
  if (!isApprovalRequest(req)) throw new Error("Invalid browser request.");
  if (k.revoked?.revoked.includes(req.pk)) throw new Error("The requesting browser's key was revoked. Reload that browser and request a new code.");
  const s = await me();
  let inbox: { secret: InboxSecret; record: InboxRecord } | undefined;
  if (k.inbox) {
    const record = k.inbox.record;
    const secret = await loadInboxSecret(s);
    if (!secret || !inboxValid(record, rootPk, root.pq?.pk ?? null) || s.inboxPub?.mlkem !== record.pub.mlkem || s.inboxPub?.x25519 !== record.pub.x25519) {
      throw new Error("Enter your recovery code in Account to load the inbox key, then approve this browser.");
    }
    inbox = { secret, record };
  }
  const { startPair, browserContext } = await pairingCode();
  const check = startPair(code, browserContext(rootPk, req.id, req.pk, req.pqpk, req.box, req.label));
  for (const until = Date.now() + 30000; ; ) {
    signal.throwIfAborted();
    const reply = await api!<{ proof?: string; error?: string }>("/api/account/pair/challenge", "POST", { id: req.id, challenge: check.challenge });
    if (!reply.ok) throw new Error(reply.data?.error ?? "Could not verify pairing.");
    if (reply.data.proof) {
      if (!check.verify(reply.data.proof)) throw new Error("Code mismatch. Close and reopen pairing on the new browser for a fresh code.");
      break;
    }
    if (Date.now() >= until) throw new Error("No response. Start a new request on the other browser.");
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  signal.throwIfAborted();
  const cred = await signCred(root, { kind: "client", pk: req.pk, label: req.label.replace(/[\x00-\x1f\x7f|]/g, " ").slice(0, 64), iat: Date.now() }, req.pqpk);
  const removed = k.revoked && JSON.stringify(k.revoked).length < 8_000 ? { revoked: k.revoked } : {}; // a longer one it hears from the devices
  const sealed = await seal(req.box, JSON.stringify({ id: req.id, ...removed, ...(k.copy ? { copy: k.copy } : {}), cred, inbox, pqRoot: root.pq ? s.pq?.root : undefined, ice: (await turnCopy()).ice }));
  const sig = await sign(root.key, browserApprovalText(req.id, sealed));
  signal.throwIfAborted();
  const r = await api!("/api/account/pair/answer", "POST", { id: req.id, sealed, sig });
  if (!r.ok) throw new Error((r.data as any)?.error ?? "could not send the approval");
  await publishCredential(cred);
}

/** Domain-separated key shared only by trusted browsers holding this account's inbox secret. */
export async function githubKey() {
  const state = await me();
  const secret = await loadInboxSecret(state);
  if (!secret || !state.cred || !(await localState()).trusted) throw new Error("Approve this browser to access GitHub connections.");
  const material = await crypto.subtle.importKey("raw", enc.encode(secret.mlkem + ":" + secret.x25519), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("doroko"), info: enc.encode("github-v1") },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const namespace = hex(await crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify(state.inboxPub))));
  return { key, namespace };
}

export async function browserSigner() {
  const { client, cred } = await me();
  if (!client || !cred) return;
  // The server goes by the credential, and knows of removed keys only what browsers and devices bring along.
  const known = server?.v ?? await savedRecord().catch(() => undefined), revoked = known?.rootPk === cred.acct ? known.revoked ?? undefined : undefined;
  return { root: cred.acct, pk: cred.pk, cred, revoked, sign: (text: string) => sign(client, text) };
}

export async function clearIdentity() {
  await store({ id: "me" });
  const db = await openDb();
  try { await new Promise<void>((res) => { const t = db.transaction(STORE, "readwrite"); t.objectStore(STORE).delete("server"); t.oncomplete = t.onabort = () => res(); }); } finally { db.close(); }
  server = undefined;

}
