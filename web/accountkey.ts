import { clientProofText, clientSdpText, credText, credValid, inboxText, inboxValid, revocationsText, type AccountCred, type ClientProof, type InboxRecord, type Revocations } from "../shared/account.ts";
import { generateInboxKey, open as openSealed, type InboxPublic, type InboxSecret } from "../shared/sealbox.ts";
import type { PqOffer } from "../shared/pqc.ts";

/**
 * This browser's side of the account key (shared/account.ts).
 *
 *   - Keys are WebCrypto Ed25519 keys stored in IndexedDB as non-extractable CryptoKeys: script on this page can use them, nothing can
 *     read them out. The account root is here only in browsers the owner trusted (by creating the key, or with the recovery code).
 *   - The recovery code never leaves this browser: it decrypts the copy of the root the server keeps, which the server cannot read.
 *   - Every device session carries a proof: this browser's credential and its signature over that session's own key offer.
 *   - A device must present a credential under the account's root, or the session is refused (unless the owner is authorizing it).
 */
type Stored = { id: "me"; client?: CryptoKey; clientPk?: string; cred?: AccountCred; root?: CryptoKey; rootPk?: string;
  /** The inbox secret (shared/sealbox.ts), encrypted with a non-extractable key of this browser; and its public half. */
  inboxWrap?: CryptoKey; inboxSealed?: { iv: ArrayBuffer; ct: ArrayBuffer }; inboxPub?: InboxPublic };
type Wrapped = { salt: string; iv: string; ct: string };
export type InboxBundle = { record: InboxRecord; wrapped: Wrapped };
export type ServerKey = { rootPk: string | null; wrapped: { salt: string; iv: string; ct: string } | null; creds: AccountCred[]; revoked: Revocations | null; inbox?: InboxBundle | null };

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

/** This browser's own key (made once). */
async function clientKey(): Promise<{ priv: CryptoKey; pk: string }> {
  const s = await me();
  if (s.client && s.clientPk) return { priv: s.client, pk: s.clientPk };
  const k = await newKey(false);
  await store({ ...s, client: k.priv, clientPk: k.pk });
  return k;
}
const browserLabel = () => {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return `${b}${os ? ` on ${os}` : ""}`;
};
async function signCred(root: CryptoKey, rootPk: string, body: Omit<AccountCred, "sig" | "acct" | "v">): Promise<AccountCred> {
  const full = { v: 1 as const, acct: rootPk, ...body };
  return { ...full, sig: await sign(root, credText(full)) };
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
let api: Api | null = null, rpc: Rpc | null = null;
export const configureAccountKey = (a: Api, r: Rpc) => { api = a; rpc = r; };
let server: { at: number; v: ServerKey } | undefined;
export async function serverKey(fresh = false): Promise<ServerKey> {
  if (!fresh && server && Date.now() - server.at < 60_000) return server.v;
  const r = await api!<ServerKey>("/api/account/key");
  if (!r.ok) throw new Error((r.data as any)?.error ?? "could not load the account key");
  server = { at: Date.now(), v: r.data };
  return r.data;
}

export type LocalState = { supported: boolean; trusted: boolean; hasRoot: boolean; clientPk?: string };
export async function localState(): Promise<LocalState> {
  const supported = await ed25519Supported();
  if (!supported) return { supported, trusted: false, hasRoot: false };
  const s = await me(), k = await serverKey().catch(() => null);
  const trusted = !!(s.cred && k?.rootPk && credValid(s.cred, k.rootPk, "client", k.revoked));
  return { supported, trusted, hasRoot: !!(s.root && k?.rootPk && s.rootPk === k.rootPk), clientPk: s.clientPk };
}

/** Create the account key. Returns the recovery code: shown once, never stored or sent anywhere. */
// ---------- the inbox key: notices are sealed to it on the devices (daemon/uplink.ts) ----------
/** A new inbox key for the account: its public half signed by the root, its secret encrypted with the recovery code (for other browsers). */
async function newInbox(root: CryptoKey, rootPk: string, codeBytes: Uint8Array<ArrayBuffer>): Promise<{ bundle: InboxBundle; secret: InboxSecret; pub: InboxPublic }> {
  const k = generateInboxKey();
  const body = { v: 1 as const, acct: rootPk, pub: k.pub };
  const record: InboxRecord = { ...body, sig: await sign(root, inboxText(body)) };
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`inbox:${rootPk}`) }, await wrapKeyFor(codeBytes, salt), enc.encode(JSON.stringify(k.secret))));
  return { bundle: { record, wrapped: { salt: b64(salt), iv: b64(iv), ct: b64(ct) } }, secret: k.secret, pub: k.pub };
}
async function unwrapInbox(b: InboxBundle, rootPk: string, codeBytes: Uint8Array<ArrayBuffer>): Promise<InboxSecret> {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(b.wrapped.iv), additionalData: enc.encode(`inbox:${rootPk}`) }, await wrapKeyFor(codeBytes, unb64(b.wrapped.salt)), unb64(b.wrapped.ct));
  return JSON.parse(new TextDecoder().decode(pt)) as InboxSecret;
}
/** Keep the inbox secret in this browser, encrypted with a key that cannot be read out of it. */
async function keepInbox(secret: InboxSecret, pub: InboxPublic) {
  const s = await me();
  const wrap = s.inboxWrap ?? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrap, enc.encode(JSON.stringify(secret)));
  await store({ ...s, inboxWrap: wrap, inboxSealed: { iv: iv.buffer, ct }, inboxPub: pub });
}
/** Open a sealed notice (title and body), or null when this browser does not hold the inbox key. */
export async function openNotice(sealed: string): Promise<{ title: string; body: string } | null> {
  const s = await me().catch(() => undefined);
  if (!s?.inboxWrap || !s.inboxSealed || !s.inboxPub) return null;
  try {
    const secret = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(s.inboxSealed.iv) }, s.inboxWrap, s.inboxSealed.ct))) as InboxSecret;
    const v = JSON.parse(await openSealed(s.inboxPub, secret, sealed)) as { title?: unknown; body?: unknown };
    return { title: typeof v.title === "string" ? v.title : "", body: typeof v.body === "string" ? v.body : "" };
  } catch { return null; }
}
/** The account's inbox key record, carried to devices with sessions and authorization. */
export async function currentInbox(): Promise<InboxRecord | undefined> {
  const k = await serverKey().catch(() => null);
  return k?.rootPk && k.inbox && inboxValid(k.inbox.record, k.rootPk) ? k.inbox.record : undefined;
}

export async function createAccountKey(password: string): Promise<string> {
  const k = await newKey(true);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", k.priv));
  const codeBytes = crypto.getRandomValues(new Uint8Array(20)), salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(k.pk) }, await wrapKeyFor(codeBytes, salt), pkcs8));
  const root = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" } as any, false, ["sign"]);
  pkcs8.fill(0);
  const inbox = await newInbox(root, k.pk, codeBytes);
  const r = await api!("/api/account/key", "POST", { password, rootPk: k.pk, wrapped: { salt: b64(salt), iv: b64(iv), ct: b64(ct) }, inbox: inbox.bundle });
  if (!r.ok) { codeBytes.fill(0); throw new Error((r.data as any)?.error ?? "could not create the account key"); }
  await trustHere(root, k.pk);
  await keepInbox(inbox.secret, inbox.pub);
  const code = codeFromBytes(codeBytes);
  codeBytes.fill(0);
  return code;
}

/** Trust this browser with the recovery code: it decrypts the root here, keeps it (non-extractable) and signs this browser's credential. */
export async function trustWithRecoveryCode(code: string): Promise<void> {
  const k = await serverKey(true);
  if (!k.rootPk || !k.wrapped) throw new Error("This account has no account key yet.");
  const codeBytes = bytesFromCode(code);
  let pkcs8: Uint8Array<ArrayBuffer>;
  try {
    pkcs8 = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(k.wrapped.iv), additionalData: enc.encode(k.rootPk) }, await wrapKeyFor(codeBytes, unb64(k.wrapped.salt)), unb64(k.wrapped.ct)));
  } catch { codeBytes.fill(0); throw new Error("That recovery code does not open this account's key."); }
  const root = await crypto.subtle.importKey("pkcs8", pkcs8 as Uint8Array<ArrayBuffer>, { name: "Ed25519" } as any, false, ["sign"]);
  pkcs8.fill(0);
  const probe = await sign(root, "doroko-probe"); // the decrypted key must be the account's root, not something the server swapped in
  const { verifySig } = await import("../shared/account.ts");
  if (!verifySig(k.rootPk, "doroko-probe", probe)) { codeBytes.fill(0); throw new Error("The stored key does not match the account's public key; it was not used."); }
  await trustHere(root, k.rootPk);
  try { // the inbox key: this browser can read notices too (an account made before inbox keys gets one now)
    if (k.inbox && inboxValid(k.inbox.record, k.rootPk)) await keepInbox(await unwrapInbox(k.inbox, k.rootPk, codeBytes), k.inbox.record.pub);
    else if (!k.inbox) {
      const inbox = await newInbox(root, k.rootPk, codeBytes);
      const r = await api!("/api/account/key/inbox", "POST", { inbox: inbox.bundle });
      if (r.ok) await keepInbox(inbox.secret, inbox.pub);
    }
  } finally { codeBytes.fill(0); server = undefined; }
}

async function trustHere(root: CryptoKey, rootPk: string) {
  const c = await clientKey();
  const cred = await signCred(root, rootPk, { kind: "client", pk: c.pk, label: browserLabel().slice(0, 64), iat: Date.now() });
  const r = await api!("/api/account/key/creds", "POST", { cred });
  if (!r.ok) throw new Error((r.data as any)?.error ?? "could not save this browser's credential");
  await store({ ...(await me()), root, rootPk, cred });
  server = undefined;
}

/** Forget the account key in this browser (the account keeps it; this browser can be trusted again with the recovery code). */
export async function forgetHere() { const s = await me(); await store({ id: "me", client: s.client, clientPk: s.clientPk }); } // the inbox key goes too

/** Reset the account key (password). Devices keep the old one pinned until `doroko account reset` is run on each. */
export async function resetAccountKey(password: string) {
  const r = await api!("/api/account/key/reset", "POST", { password });
  if (!r.ok) throw new Error((r.data as any)?.error ?? "could not reset the account key");
  await forgetHere(); server = undefined;
}

async function rootHere(): Promise<{ root: CryptoKey; rootPk: string; k: ServerKey }> {
  const s = await me(), k = await serverKey(true);
  if (!s.root || !s.rootPk || s.rootPk !== k.rootPk) throw new Error("This browser does not hold the account key. Trust it with your recovery code first.");
  return { root: s.root, rootPk: s.rootPk, k };
}

/** A credential for a device (its identity key, whose fingerprint the owner confirmed), to send it with `account.pin`. */
export async function deviceCredential(deviceId: string, idpk: string, name: string) {
  const { root, rootPk, k } = await rootHere();
  const cred = await signCred(root, rootPk, { kind: "device", pk: idpk, dev: deviceId, label: name.slice(0, 64).replace(/[\x00-\x1f\x7f|]/g, " "), iat: Date.now() });
  const r = await api!("/api/account/key/creds", "POST", { cred });
  if (!r.ok) throw new Error((r.data as any)?.error ?? "could not save the device's credential");
  server = undefined;
  return { cred, revoked: k.revoked ?? undefined };
}

/** Revoke credentials (a lost browser, a device given away). Devices learn it now (online ones) or at their next session. */
export async function revoke(pks: string[]): Promise<Revocations> {
  const { root, rootPk, k } = await rootHere();
  const body = { v: 1 as const, acct: rootPk, seq: (k.revoked?.seq ?? 0) + 1, revoked: [...new Set([...(k.revoked?.revoked ?? []), ...pks])] };
  const revoked: Revocations = { ...body, sig: await sign(root, revocationsText(body)) };
  const r = await api!("/api/account/key/revocations", "POST", { revoked });
  if (!r.ok) throw new Error((r.data as any)?.error ?? "could not save the revocation");
  server = undefined;
  return revoked;
}

/**
 * Authorize a device for the account: a session to it (the owner confirms its fingerprint the first time, as always), then its credential
 * under the root, which the device pins. A device already pinned to another account is refused here and must be reset on the device.
 */
export async function authorizeDevice(deviceId: string, name: string, idpkOf: (id: string) => string | undefined) {
  const { rootPk } = await rootHere();
  await withAuthorizing(deviceId, async () => {
    const st = await rpc!<{ acct: string | null }>(deviceId, "account.status");
    if (st.acct && st.acct !== rootPk) throw new Error(`${name} belongs to another account key. To move it, run on it: doroko account reset`);
    const idpk = idpkOf(deviceId);
    if (!idpk) throw new Error("The device's key was not confirmed, so it was not authorized.");
    const { cred, revoked } = await deviceCredential(deviceId, idpk, name);
    const inbox = await currentInbox();
    await rpc!(deviceId, "account.pin", { cred, ...(revoked ? { revoked } : {}), ...(inbox ? { inbox } : {}) });
  });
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
  if (!s?.cred || !s.client) return undefined;
  return { cred: s.cred, sig: await sign(s.client, clientProofText(deviceId, scope, offer)) };
}
export async function proofForSdp(deviceId: string, scope: string, sdp: string): Promise<ClientProof | undefined> {
  const s = await me().catch(() => undefined);
  if (!s?.cred || !s.client) return undefined;
  const h = hex(await crypto.subtle.digest("SHA-256", enc.encode(sdp)));
  return { cred: s.cred, sig: await sign(s.client, clientSdpText(deviceId, scope, h)) };
}

/** Devices being authorized right now: their first session may lack a credential (the owner confirmed the fingerprint instead). */
const authorizing = new Set<string>();
export async function withAuthorizing<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
  authorizing.add(deviceId);
  try { return await fn(); } finally { authorizing.delete(deviceId); }
}

/** After the device proved its identity key: is it one of this account's devices? Throws when not. The account key is required. */
export async function checkDeviceAccount(deviceId: string, idpk: string | undefined, cred: unknown) {
  if (!api) return; // not the dashboard (unit tests of the handshake alone)
  if (authorizing.has(deviceId)) return;
  const k = await serverKey().catch(() => null);
  if (!k?.rootPk) throw new Error("Set up your account key first (Account → Account key): devices are reached only with it.");
  if (!idpk || !credValid(cred, k.rootPk, "device", k.revoked) || cred.pk !== idpk || cred.dev !== deviceId)
    throw new Error("This device is not authorized for your account key (or belongs to another account), so it was not used. Authorize it in Account → Account key; if it was authorized before, check it with `doroko account` on the device.");
}
