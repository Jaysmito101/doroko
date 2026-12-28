import { credValid, isAccountCred, pqRootValid, revocationsValid, verifySig, type AccountCred, type PqRoot, type PqRootKey, type Revocations } from "../shared/account.ts";
import { requestText } from "../shared/identity.ts";
import { config } from "./config.ts";
import { sha256, token } from "./crypto.ts";
import { legacyBrowser, legacyKey, legacyRevocations, legacyRoot } from "./legacy.ts";

/**
 * Who belongs to an account. An account is a root key: its id here is that key's hash, and nothing about it is stored. Browsers and devices
 * bring the credential their root signed and prove they hold its key. While it runs this server remembers what they brought along: the
 * newest list of removed keys, and the account's post-quantum root. After a restart those are unknown until the first of them connects.
 * Devices keep the list themselves and refuse a removed browser whatever this server says.
 */
export type Session = { userId: string; principalId: string };
const challenges = new Map<string, number>();
/** Something to sign, good for a minute; null when too many are waiting. */
export function newChallenge(now = Date.now()): string | null {
  if (challenges.size >= 1024) for (const [n, expiry] of challenges) if (expiry <= now) challenges.delete(n);
  if (challenges.size >= 4096) return null;
  const nonce = token();
  challenges.set(nonce, now + 60_000);
  return nonce;
}
/** Whether this server gave out that challenge and it is still good. Each works once. */
export function takeChallenge(nonce: unknown, now = Date.now()): boolean {
  if (typeof nonce !== "string") return false;
  const expiry = challenges.get(nonce);
  challenges.delete(nonce);
  return !!expiry && expiry > now;
}

export const userIdOf = (root: string) => sha256(root);
/** Accounts something signed by their root was shown of, the latest last. */
const met = new Map<string, { root: string; pq?: PqRoot }>();
const MAX_ACCOUNTS = 50_000;
export function meet(root: string): string {
  const id = userIdOf(root), was = met.get(id);
  met.delete(id); met.set(id, was ?? { root });
  if (met.size > MAX_ACCOUNTS) for (const old of met.keys()) if (old !== id && !inUse(old)) { met.delete(old); break; }
  return id;
}
export const rootOf = (userId: string) => met.get(userId)?.root ?? legacyRoot(userId);
/** Whether anyone of an account is connected (server/index.ts): what is remembered of the others makes room first. */
let inUse: (userId: string) => boolean = () => false;
export const whoIsHere = (f: (userId: string) => boolean) => { inUse = f; };

/** The account's post-quantum root, once one of its browsers or devices told. The first one stays while the server runs. */
export function pqRootRecord(root: string): PqRoot | null {
  const known = met.get(userIdOf(root))?.pq, old = known ? null : legacyKey(userIdOf(root))?.pq?.record;
  return known ?? (pqRootValid(old, root) ? old : null);
}
export const pqRootOf = (root: string): PqRootKey => pqRootRecord(root)?.pk ?? null;
/** Returns whether this is the account's post-quantum root now. */
export function notePqRoot(root: string, r: unknown): boolean {
  if (!pqRootValid(r, root)) return false;
  const known = pqRootRecord(root);
  if (!known) met.get(meet(root))!.pq = { v: 1, acct: root, pk: r.pk, sig: r.sig };
  return !known || known.pk === r.pk;
}

// ---------------- the newest list of removed keys, per account ----------------
const lists = new Map<string, Revocations>();
let listed = 0; // keys on all of them
const MAX_LISTED = 500_000;
function keepList(root: string, r: Revocations) {
  listed += r.revoked.length + 1 - (lists.has(root) ? lists.get(root)!.revoked.length + 1 : 0);
  lists.delete(root); lists.set(root, r);
  if (listed > MAX_LISTED) for (const [old, l] of lists) {
    if (old === root || inUse(userIdOf(old))) continue;
    lists.delete(old); listed -= l.revoked.length + 1;
    if (listed <= MAX_LISTED) break;
  }
}
export function revocationsOf(root: string): Revocations | null {
  const known = lists.get(root);
  if (known) return known;
  const r = legacyRevocations(root);
  if (r) keepList(root, r);
  return r;
}
const onRevoked = new Set<(root: string) => void>();
/** Told when an account's list grew: whoever is on it has to go. */
export const whenRevoked = (f: (root: string) => void) => { onRevoked.add(f); };
/** A list someone of the account brought along. Taken when its root signed it, it is newer, and it takes nothing back. */
export function noteRevocations(root: string, r: unknown): boolean {
  if (!revocationsValid(r, root, pqRootOf(root))) return false;
  const known = revocationsOf(root);
  if (known && (r.seq <= known.seq || known.revoked.some((pk) => !r.revoked.includes(pk)))) return false;
  keepList(root, { v: 1, acct: root, seq: r.seq, revoked: r.revoked, sig: r.sig, ...(r.pq ? { pq: r.pq } : {}) });
  for (const f of onRevoked) f(root);
  return true;
}
export const isRevoked = (root: string, pk: string) => !!revocationsOf(root)?.revoked.includes(pk);

// ---------------- browsers that showed their credential since this server started ----------------
const browsers = new Map<string, { root: string; label: string }>();
const MAX_BROWSERS = 50_000;
/** The whole credentials of the last ones: their account's other browsers hear of them, also when it has no device yet to tell them. */
const shown = new Map<string, AccountCred>();
const MAX_SHOWN = 2000;
export const recentBrowsers = (root: string) => [...shown.values()].filter((c) => c.acct === root && !isRevoked(root, c.pk)).slice(-50);
/** A browser's credential, checked. That it holds the key too is for the caller to check. */
export function admitBrowser(root: string, cred: unknown): Session | null {
  // Signing in checks Ed25519 only: it reaches this mailbox, not the devices. A browser from before the account's post-quantum root must still
  // get in to ask for its new credential; browsers and devices insist on both signatures themselves.
  if (!isAccountCred(cred) || !credValid(cred, root, "client", revocationsOf(root), null)) return null;
  browsers.delete(cred.pk); browsers.set(cred.pk, { root, label: cred.label });
  if (browsers.size > MAX_BROWSERS) browsers.delete(browsers.keys().next().value!);
  shown.delete(cred.pk); shown.set(cred.pk, { v: 1, acct: root, kind: "client", pk: cred.pk, label: cred.label, iat: cred.iat, sig: cred.sig, ...(cred.pq ? { pq: { pk: cred.pq.pk, sig: cred.pq.sig } } : {}) });
  if (shown.size > MAX_SHOWN) shown.delete(shown.keys().next().value!);
  return { userId: meet(root), principalId: cred.pk };
}
export const browserLabel = (pk: string) => browsers.get(pk)?.label ?? "";

/** A browser this server has seen the credential of, that was not removed since. */
export function authorized(root: string, pk: string): Session | null {
  if (isRevoked(root, pk)) return null;
  if (browsers.get(pk)?.root === root) return { userId: meet(root), principalId: pk };
  const before = legacyBrowser(userIdOf(root), pk); // a tab from before 0.5.15 does not bring its credential along
  return before ? admitBrowser(root, before) : null;
}

export async function authenticateRequest(req: Request) {
  const match = /^Doroko ([a-f0-9]{64})\.([a-f0-9]{64})\.([\w-]{43})\.([a-f0-9]{128})$/.exec(req.headers.get("authorization") ?? "");
  if (!match) return null;
  const root = match[1]!, pk = match[2]!, nonce = match[3]!, sig = match[4]!;
  if (!takeChallenge(nonce)) return null;
  const { pathname, search } = new URL(req.url);
  const digest = new Bun.CryptoHasher("sha256").update(await req.clone().arrayBuffer()).digest("hex");
  const text = requestText(config.origin, nonce, root, pk, req.method, pathname + search, digest);
  return verifySig(pk, text, sig) ? authorized(root, pk) : null;
}
