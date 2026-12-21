import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { PqOffer } from "./pqc.ts";
import { isInboxPublic, type InboxPublic } from "./sealbox.ts";

/**
 * Account keys: what makes "only my own browsers can reach my own devices" a property of the cryptography, not of the server's database.
 *
 *   root        one Ed25519 key per account. Its private half lives only in browsers the owner trusted (non-extractable) and, for recovery,
 *               encrypted with a recovery code the server never sees. The server stores only the public half.
 *   credential  the root's signature over another key: a browser installation's key ("client") or a device's identity key ("device").
 *   revocations the root's signed, numbered list of credential keys that no longer count.
 *
 * A device pins its account's root. From then on it accepts a session (requests, shell, desktop, remote browser) only from a client that
 * presents a credential under that root and signs that session's key offer with the credential's key; another account's browser, or the
 * server, cannot. A browser of an account with a root accepts only devices that present a credential under it.
 */
export type CredKind = "client" | "device";
export type AccountCred = { v: 1; acct: string; kind: CredKind; pk: string; dev?: string; label: string; iat: number; sig: string };
export type Revocations = { v: 1; acct: string; seq: number; revoked: string[]; sig: string };
export type ClientProof = { cred: AccountCred; sig: string };

const HEX32 = /^[0-9a-f]{64}$/, HEX64 = /^[0-9a-f]{128}$/, DEV = /^[A-Za-z0-9_-]{1,64}$/;
const CTRL = /[\x00-\x1f\x7f|]/;
const enc = new TextEncoder();
const unhex = (s: string) => Uint8Array.from(s.match(/.{2}/g) ?? [], (h) => parseInt(h, 16));
export const MAX_REVOKED = 1000;

export const credText = (c: Omit<AccountCred, "sig">) => `doroko-cred-v1|${c.acct}|${c.kind}|${c.pk}|${c.dev ?? ""}|${c.label}|${c.iat}`;
export const revocationsText = (r: Omit<Revocations, "sig">) => `doroko-revoke-v1|${r.acct}|${r.seq}|${[...r.revoked].sort().join(",")}`;
/** What a client signs to open a session with a device: bound to that device and to the session's own ephemeral key offer. */
export const clientProofText = (deviceId: string, scope: string, offer: Pick<PqOffer, "mlkemPk" | "x25519Pk" | "nonce">) =>
  `doroko-client-v1|${deviceId}|${scope}|${offer.mlkemPk}|${offer.x25519Pk}|${offer.nonce}`;
/** For a session without a key offer (the desktop's WebRTC offer): bound to the SDP's hash. */
export const clientSdpText = (deviceId: string, scope: string, sdpSha256: string) => `doroko-client-sdp-v1|${deviceId}|${scope}|${sdpSha256}`;

export function verifySig(pk: string, text: string, sig: string): boolean {
  if (!HEX32.test(pk) || !HEX64.test(sig)) return false;
  try { return ed25519.verify(unhex(sig), enc.encode(text), unhex(pk)); } catch { return false; }
}

export function isAccountCred(v: unknown): v is AccountCred {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return c.v === 1 && typeof c.acct === "string" && HEX32.test(c.acct) && (c.kind === "client" || c.kind === "device")
    && typeof c.pk === "string" && HEX32.test(c.pk) && (c.dev === undefined || (typeof c.dev === "string" && DEV.test(c.dev)))
    && (c.kind !== "device" || typeof c.dev === "string")
    && typeof c.label === "string" && c.label.length <= 64 && !CTRL.test(c.label)
    && Number.isSafeInteger(c.iat) && (c.iat as number) > 0 && typeof c.sig === "string" && HEX64.test(c.sig);
}
export function isRevocations(v: unknown): v is Revocations {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return r.v === 1 && typeof r.acct === "string" && HEX32.test(r.acct) && Number.isSafeInteger(r.seq) && (r.seq as number) >= 0
    && Array.isArray(r.revoked) && r.revoked.length <= MAX_REVOKED && r.revoked.every((x) => typeof x === "string" && HEX32.test(x))
    && typeof r.sig === "string" && HEX64.test(r.sig);
}
export const isClientProof = (v: unknown): v is ClientProof =>
  !!v && typeof v === "object" && isAccountCred((v as ClientProof).cred) && typeof (v as ClientProof).sig === "string" && HEX64.test((v as ClientProof).sig);

/** A credential signed by `acct` (the account's root), of the expected kind, not revoked. */
export function credValid(c: unknown, acct: string, kind: CredKind, revoked?: Revocations | null): c is AccountCred {
  if (!isAccountCred(c) || c.acct !== acct || c.kind !== kind) return false;
  if (revoked && revoked.acct === acct && revoked.revoked.includes(c.pk)) return false;
  const { sig, ...body } = c;
  return verifySig(acct, credText(body), sig);
}
export function revocationsValid(r: unknown, acct: string): r is Revocations {
  if (!isRevocations(r) || r.acct !== acct) return false;
  const { sig, ...body } = r;
  return verifySig(acct, revocationsText(body), sig);
}

/** The whole check a device makes before it accepts a session (see the top of this file). */
export function clientAllowed(proof: unknown, acct: string, revoked: Revocations | null, text: string): boolean {
  if (!isClientProof(proof) || !credValid(proof.cred, acct, "client", revoked)) return false;
  return verifySig(proof.cred.pk, text, proof.sig);
}

/** The account's inbox key (shared/sealbox.ts), signed by the root: devices seal notices to it, so the server stores only ciphertext. */
export type InboxRecord = { v: 1; acct: string; pub: InboxPublic; sig: string };
export const inboxText = (r: Omit<InboxRecord, "sig">) => `doroko-inbox-v1|${r.acct}|${r.pub.mlkem}|${r.pub.x25519}`;
export function inboxValid(r: unknown, acct: string): r is InboxRecord {
  if (!r || typeof r !== "object") return false;
  const x = r as InboxRecord;
  if (x.v !== 1 || x.acct !== acct || !isInboxPublic(x.pub) || typeof x.sig !== "string") return false;
  const { sig, ...body } = x;
  return verifySig(acct, inboxText(body), sig);
}
export const isInboxRecordShape = (r: unknown): r is InboxRecord => !!r && typeof r === "object" && (r as InboxRecord).v === 1 && typeof (r as InboxRecord).acct === "string" && HEX32.test((r as InboxRecord).acct)
  && isInboxPublic((r as InboxRecord).pub) && typeof (r as InboxRecord).sig === "string" && HEX64.test((r as InboxRecord).sig);

// ---------------- pairing a device: both sides check ----------------
// The DEVICE learns which account it belongs to from a code its owner types on it (copied from a trusted browser: `doroko account trust
// <code>`, or part of the install command). The browser checks the pairing code against the one printed locally on the device.
const B32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const toB32 = (b: Uint8Array) => { let bits = 0, v = 0, o = ""; for (const x of b) { v = (v << 8) | x; bits += 8; while (bits >= 5) { o += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } } if (bits) o += B32[(v << (5 - bits)) & 31]; return o; };
const fromB32 = (s: string) => { let bits = 0, v = 0; const o: number[] = []; for (const c of s) { const i = B32.indexOf(c); if (i < 0) return null; v = (v << 5) | i; bits += 5; if (bits >= 8) { o.push((v >>> (bits - 8)) & 255); bits -= 8; } } return new Uint8Array(o); };

/** The account's code for a device: its root public key in base32 with a 2-character check, in groups ("ABCDE-FGHJK-..."). */
export function accountCode(rootPk: string): string {
  const raw = unhex(rootPk), check = sha256(raw).subarray(0, 1);
  return toB32(new Uint8Array([...raw, ...check])).match(/.{1,5}/g)!.join("-");
}
/** The root public key in an account code, or null when it is mistyped (the check catches most typos). */
export function parseAccountCode(code: string): string | null {
  const clean = normalizePairCode(code);
  const b = fromB32(clean);
  if (!b || b.length !== 33 || toB32(b) !== clean) return null;
  const raw = b.subarray(0, 32);
  if (sha256(raw)[0] !== b[32]) return null;
  return Array.from(raw, (x) => x.toString(16).padStart(2, "0")).join("");
}
export const normalizePairCode = (code: string) => code.toUpperCase().replace(/[\s-]/g, "");

function verificationCode(text: string): string {
  return toB32(sha256(enc.encode(text)).subarray(0, 16)).match(/.{1,5}/g)!.join("-");
}

export function pairingCode(rootPk: string, deviceId: string, devicePk: string): string {
  return verificationCode(JSON.stringify(["doroko-device-pair-v1", rootPk, deviceId, devicePk]));
}

export function browserPairCode(rootPk: string, id: string, clientPk: string, box: InboxPublic): string {
  return verificationCode(JSON.stringify(["doroko-browser-pair-v1", rootPk, id, clientPk, box.mlkem, box.x25519]));
}

export const browserApprovalText = (id: string, sealed: string) => `doroko-browser-approval-v1|${id}|${sealed}`;
