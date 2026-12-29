import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { inboxValid, isInboxRecordShape, isPqRootShape, isRevocations, normalizePairCode, pqRootValid, verifySig, type InboxRecord, type PqRoot, type PqRootKey, type Revocations } from "./account.ts";
import { isPqSignature, verifyPq } from "./pqsig.ts";
import { parseMeet, type MeetSettings } from "./meet.ts";
import type { RtcIceServer } from "./rtcrpc.ts";

/**
 * The recovery copy of an account: the private half of its root, the post-quantum root's seed and the inbox secret, each encrypted with the
 * owner's recovery code. Every device and trusted browser keeps one, and the owner can save it as a file; no server has it. It is of no use
 * without the code (160 random bits), and the root signed it, so nobody can swap in another. The newest one counts.
 */
export type Wrapped = { salt: string; iv: string; ct: string };
export type RecoveryCopy = { v: 1; acct: string; iat: number; wrapped: Wrapped; inbox?: { record: InboxRecord; wrapped: Wrapped }; pq?: { record: PqRoot; wrapped: Wrapped }; sig: string; pqsig?: string };

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
export function isWrapped(v: unknown, maxCiphertext = 1024): v is Wrapped {
  if (!v || typeof v !== "object") return false;
  const { salt, iv, ct } = v as Partial<Wrapped>;
  return typeof salt === "string" && salt.length <= 64 && B64.test(salt) && typeof iv === "string" && iv.length <= 64 && B64.test(iv)
    && typeof ct === "string" && ct.length <= maxCiphertext && B64.test(ct);
}
export function isRecoveryCopy(v: unknown): v is RecoveryCopy {
  if (!v || typeof v !== "object") return false;
  const c = v as Partial<RecoveryCopy>;
  return c.v === 1 && typeof c.acct === "string" && /^[0-9a-f]{64}$/.test(c.acct) && Number.isSafeInteger(c.iat) && c.iat! > 0 && isWrapped(c.wrapped)
    && (c.inbox === undefined || (!!c.inbox && isInboxRecordShape(c.inbox.record) && isWrapped(c.inbox.wrapped, 8192)))
    && (c.pq === undefined || (!!c.pq && isPqRootShape(c.pq.record) && isWrapped(c.pq.wrapped)))
    && typeof c.sig === "string" && /^[0-9a-f]{128}$/.test(c.sig) && (c.pqsig === undefined || isPqSignature(c.pqsig));
}
export function recoveryText(c: Omit<RecoveryCopy, "sig" | "pqsig">): string {
  const w = (x: Wrapped) => [x.salt, x.iv, x.ct];
  return "doroko-recovery-v1|" + bytesToHex(sha256(utf8ToBytes(JSON.stringify([c.acct, c.iat, w(c.wrapped), c.inbox ? [c.inbox.record.sig, w(c.inbox.wrapped)] : null, c.pq ? [c.pq.record.pk, w(c.pq.wrapped)] : null]))));
}
/** A copy the account's root signed, that brings back everything the account has: with a post-quantum root (`pqRoot`), that one too. */
export function recoveryValid(v: unknown, acct: string, pqRoot: PqRootKey): v is RecoveryCopy {
  if (!isRecoveryCopy(v) || v.acct !== acct || !verifySig(acct, recoveryText(v), v.sig)) return false;
  if (v.pq && !pqRootValid(v.pq.record, acct)) return false;
  if (v.inbox && !inboxValid(v.inbox.record, acct, pqRoot)) return false;
  return !pqRoot || (v.pq?.record.pk === pqRoot && verifyPq(pqRoot, recoveryText(v), v.pqsig));
}
/** Only what it should hold, whoever sent it. */
export const cleanRecovery = (c: RecoveryCopy): RecoveryCopy => {
  const w = ({ salt, iv, ct }: Wrapped) => ({ salt, iv, ct });
  return { v: 1, acct: c.acct, iat: c.iat, wrapped: w(c.wrapped),
    ...(c.inbox ? { inbox: { record: { v: 1 as const, acct: c.acct, pub: { mlkem: c.inbox.record.pub.mlkem, x25519: c.inbox.record.pub.x25519 }, sig: c.inbox.record.sig, ...(c.inbox.record.pq ? { pq: c.inbox.record.pq } : {}) }, wrapped: w(c.inbox.wrapped) } } : {}),
    ...(c.pq ? { pq: { record: { v: 1 as const, acct: c.acct, pk: c.pq.record.pk, sig: c.pq.record.sig }, wrapped: w(c.pq.wrapped) } } : {}), sig: c.sig, ...(c.pqsig ? { pqsig: c.pqsig } : {}) };
};
/** The one to keep. One with the post-quantum root beats one from before it, which could not bring that back. */
export function newerRecovery(a: RecoveryCopy | undefined, b: RecoveryCopy | undefined): RecoveryCopy | undefined {
  if (!a || !b) return a ?? b;
  if (!a.pq !== !b.pq) return a.pq ? a : b;
  return b.iat > a.iat || (b.iat === a.iat && b.sig > a.sig) ? b : a;
}

// ---------------- as a file ----------------
export const recoveryFile = (copy: RecoveryCopy) => JSON.stringify({ doroko: "recovery", v: 1, note: "Encrypted. It brings your Doroko account back together with your recovery code, and is of no use without it.", copy }, null, 1);
export function parseRecoveryFile(text: string): RecoveryCopy {
  let j: { doroko?: unknown; copy?: unknown } | undefined;
  try { j = text.length < 200_000 ? JSON.parse(text) : undefined; } catch { /* said below */ }
  if (j?.doroko !== "recovery" || !isRecoveryCopy(j.copy) || !recoveryValid(j.copy, j.copy.acct, j.copy.pq?.record.pk ?? null)) throw new Error("That is not a Doroko recovery file, or it is damaged.");
  return cleanRecovery(j.copy);
}

// ---------------- from one of the owner's devices to a new browser (`doroko account recover`) ----------------
/**
 * The device seals the copy with a one-time code it prints and leaves it on the server for a few minutes, under a name made from that code.
 * The server learns neither: the code is 60 random bits, stretched, and what it would open is still encrypted with the recovery code.
 * When the two may also meet through public relays (shared/meeting.ts), where anyone could keep what passes, the code is 100 bits.
 */
export type Handover = { copy: RecoveryCopy; revoked?: Revocations; ice?: RtcIceServer[];
  /** How the owner's devices are found, and which there are: a browser that has no server to ask starts from these (they prove themselves). */
  meet?: MeetSettings; devices?: { id: string; name: string; pk: string }[] };
const isKnown = (v: unknown) => { const d = v as { id?: unknown; name?: unknown; pk?: unknown } | null; return !!d && typeof d.id === "string" && /^[\w-]{1,64}$/.test(d.id) && typeof d.name === "string" && d.name.length <= 64 && typeof d.pk === "string" && /^[0-9a-f]{64}$/.test(d.pk); };
/** What the browser asks for over the relays: it goes to no device by name. */
export const RECOVERY_LABEL = "recovery", RECOVERY_METHOD = "recovery.take";
export const RECOVERY_MINUTES = 10, MAX_SEALED = 192 * 1024;
export const recoverPurpose = (id: string, sealed: string) => `recover:${id}:${bytesToHex(sha256(utf8ToBytes(sealed)))}`;
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const newDeviceCode = (relays = false) => Array.from(crypto.getRandomValues(new Uint8Array(relays ? 20 : 12)), (x) => ALPHA[x & 31]).join("").match(/.{4}/g)!.join("-");
export const validDeviceCode = (code: string) => { const c = normalizePairCode(code); return (c.length === 12 || c.length === 20) && [...c].every((x) => ALPHA.includes(x)); };
async function keysOf(code: string) {
  if (!validDeviceCode(code)) throw new Error("Enter the code the device printed: 3 or 5 groups of 4 letters and digits.");
  const bits = await pbkdf2Async(sha256, utf8ToBytes(normalizePairCode(code)), utf8ToBytes("doroko-recover-v1"), { c: 100_000, dkLen: 96 });
  return { id: bytesToHex(bits.subarray(0, 32)), key: await crypto.subtle.importKey("raw", new Uint8Array(bits.subarray(32, 64)), "AES-GCM", false, ["encrypt", "decrypt"]),
    /** For meeting through relays; none for a short code. */ meet: normalizePairCode(code).length === 20 ? bytesToHex(bits.subarray(64)) : undefined };
}
export const handoverKeys = async (code: string) => { const { id, meet } = await keysOf(code); return { id, meet }; };
export async function sealHandover(code: string, h: Handover) {
  const { id, key } = await keysOf(code), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) }, key, new TextEncoder().encode(JSON.stringify(h))));
  let bin = "";
  for (const x of [...iv, ...ct]) bin += String.fromCharCode(x);
  return { id, sealed: btoa(bin) };
}
export async function openHandover(code: string, sealed: string): Promise<Handover> {
  const { id, key } = await keysOf(code);
  let h: Handover | undefined;
  try {
    const b = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
    h = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12), additionalData: new TextEncoder().encode(id) }, key, b.subarray(12)))) as Handover;
  } catch { /* said below */ }
  if (!h || !isRecoveryCopy(h.copy) || !recoveryValid(h.copy, h.copy.acct, h.copy.pq?.record.pk ?? null)) throw new Error("What the device sent could not be read. Run doroko account recover again.");
  return { copy: cleanRecovery(h.copy), ...(isRevocations(h.revoked) ? { revoked: h.revoked } : {}), ...(Array.isArray(h.ice) ? { ice: h.ice } : {}),
    ...(parseMeet(h.meet) ? { meet: parseMeet(h.meet)! } : {}), ...(Array.isArray(h.devices) ? { devices: h.devices.filter(isKnown).slice(0, 100).map(({ id, name, pk }) => ({ id, name, pk })) } : {}) };
}
/** The owner's word that a server from before 0.5.16 may delete what it kept of the account. */
export const forgetText = (origin: string, acct: string) => `doroko-forget-v1|${origin}|${acct}`;
