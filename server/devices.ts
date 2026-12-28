import { credValid, verifySig, type AccountCred } from "../shared/account.ts";
import { deviceText, enrollPurpose, type DeviceProof } from "../shared/identity.ts";
import { isRevoked, meet, revocationsOf, rootOf, userIdOf } from "./auth.ts";
import { config } from "./config.ts";
import { sha256, token } from "./crypto.ts";
import { legacyRemoved } from "./legacy.ts";

/**
 * Devices as this server knows them: only while they are connected, or being added. A device belongs to an account because that account's
 * root signed its credential (shared/account.ts), which it shows each time it connects. Until a trusted browser has signed one, it is a
 * guest: let in because it used an install token that browser asked for, and good for nothing but being authorized.
 */
export type Known = { owner: string; root: string; id: string; idpk: string; name: string; /** Whether its account's root signed for it. */ member: boolean };
/** `removed`: its owner took it out of the account. `unknown`: anything else that does not check out. */
export type Refused = "removed" | "unknown";

type Guest = { owner: string; root: string; id: string; name: string; until: number };
const guests = new Map<string, Guest>(); // by its key
const GUEST_MS = 24 * 3600_000, MAX_GUESTS = 5000, GUESTS_EACH = 20;
type Invite = { owner: string; root: string; until: number; device?: string };
const invites = new Map<string, Invite>(); // by the token's hash
function prune(now = Date.now()) {
  for (const [k, g] of guests) if (g.until <= now) guests.delete(k);
  for (const [k, i] of invites) if (i.until <= now) invites.delete(k);
}
setInterval(prune, 60_000).unref();

const originOk = (origin: string, host: string) => { try { const h = new URL(origin).host; return h === config.publicUrl.host || h === host; } catch { return false; } };
/** Checks a device's proof over a challenge of ours. `host`: the address it reached this server under. */
export function proveDevice(p: DeviceProof, purpose: string, nonce: string, host: string, now = Date.now()): Known | Refused {
  if (!originOk(p.origin, host) || !verifySig(p.idpk, deviceText(purpose, p.origin, nonce, p.id, p.idpk), p.sig)) return "unknown";
  if (!p.cred) {
    const g = guests.get(p.idpk), root = g?.root;
    if (!g || !root || g.id !== p.id || g.until <= now) return "unknown";
    g.until = now + GUEST_MS;
    return { owner: g.owner, root, id: g.id, idpk: p.idpk, name: g.name, member: false };
  }
  return memberDevice(p.cred, p.id, p.idpk);
}
function memberDevice(cred: AccountCred, id: string, idpk: string): Known | Refused {
  // Ed25519 only, as for browsers: this opens the mailbox. Browsers and the other devices insist on both signatures.
  if (cred.pk !== idpk || cred.dev !== id || !credValid(cred, cred.acct, "device", null, null)) return "unknown";
  if (revocationsOf(cred.acct)?.revoked.includes(idpk) || legacyRemoved(userIdOf(cred.acct), cred)) return "removed";
  return { owner: meet(cred.acct), root: cred.acct, id, idpk, name: cred.label, member: true };
}

// ---------------- adding one ----------------
/** A one-time token for the install command. Only its hash stays here, in memory. */
export function invite(owner: string, now = Date.now()) {
  prune(now);
  const t = token(32), id = sha256(t), root = rootOf(owner);
  if (!root) throw new Error("unknown account");
  invites.set(id, { owner, root, until: now + config.enrollTtlMs });
  return { token: t, id };
}
/** Which device used that token, once one did; null when there is no such token any more. */
export const invited = (owner: string, id: string, now = Date.now()) => { const i = invites.get(id); return i && i.owner === owner && i.until > now ? { device: i.device ?? null } : null; };
/**
 * A device joins with the id and key it made itself. `taken`: another device of the account is connected under that id, so this one has to
 * choose another (the token is still good). `revoked`: the key was removed from the account for good, so it needs a new one.
 */
export function join(t: string, name: string, p: DeviceProof, nonce: string, host: string, online: (owner: string, id: string) => string | undefined, now = Date.now()): { owner: string; id: string; member: boolean } | "taken" | "revoked" | null {
  prune(now);
  const hash = sha256(t), i = invites.get(hash);
  if (!i || i.device || i.until <= now || !originOk(p.origin, host) || !verifySig(p.idpk, deviceText(enrollPurpose(hash), p.origin, nonce, p.id, p.idpk), p.sig)) return null;
  const { root } = i;
  if (isRevoked(root, p.idpk)) return "revoked";
  const there = online(i.owner, p.id);
  if (there && there !== p.idpk) return "taken";
  const known = p.cred ? memberDevice(p.cred, p.id, p.idpk) : null;
  if (known === "removed") return "revoked";
  const member = !!known && known !== "unknown" && known.owner === i.owner;
  if (!member) {
    const mine = [...guests].filter(([, g]) => g.owner === i.owner);
    if (mine.length >= GUESTS_EACH) guests.delete(mine[0]![0]);
    if (guests.size >= MAX_GUESTS) return null;
    guests.delete(p.idpk); guests.set(p.idpk, { owner: i.owner, root, id: p.id, name, until: now + GUEST_MS });
  }
  i.device = p.id;
  return { owner: i.owner, id: p.id, member };
}
/** Its owner does not want it after all. */
export function dismiss(owner: string, id: string) {
  let n = 0;
  for (const [k, g] of guests) if (g.owner === owner && g.id === id) { guests.delete(k); n++; }
  return n > 0;
}
