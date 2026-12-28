import { credValid, isAccountCred, revocationsValid, verifySig, type AccountCred, type PqRoot, type PqRootKey, type Revocations } from "../shared/account.ts";
import { requestText } from "../shared/identity.ts";
import { config } from "./config.ts";
import { token } from "./crypto.ts";
import { db } from "./db.ts";
import { legacyBrowser, legacyRevocations } from "./legacy.ts";

/**
 * Who belongs to an account. Browsers and devices bring the credential their account's root signed and prove they hold its key; this server
 * looks nothing up. It only remembers, while it runs, the newest list of removed keys that any of them brought along: after a restart that
 * list is unknown until the first of them connects. Devices keep the list themselves and refuse a removed browser whatever this server says.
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

type Account = { user_id: string; root_pk: string; pq: string | null };
export const accountOf = (root: string) => db.query<Account, [string]>("SELECT user_id, root_pk, pq FROM account_keys WHERE root_pk = ?").get(root);
export const rootOf = (userId: string) => db.query<{ root_pk: string }, [string]>("SELECT root_pk FROM account_keys WHERE user_id = ?").get(userId)?.root_pk ?? null;
export const pqRootOf = (stored: string | null | undefined): PqRootKey => stored ? (JSON.parse(stored) as { record: PqRoot }).record.pk : null;

// ---------------- the newest list of removed keys, per account ----------------
const lists = new Map<string, Revocations | null>();
export function revocationsOf(root: string): Revocations | null {
  let r = lists.get(root);
  if (r === undefined) { r = legacyRevocations(root); if (r) lists.set(root, r); }
  return r;
}
const onRevoked = new Set<(root: string) => void>();
/** Told when an account's list grew: whoever is on it has to go. */
export const whenRevoked = (f: (root: string) => void) => { onRevoked.add(f); };
/** A list someone of the account brought along. Taken when its root signed it, it is newer, and it takes nothing back. */
export function noteRevocations(root: string, r: unknown): boolean {
  const account = accountOf(root), known = revocationsOf(root);
  if (!account || !revocationsValid(r, root, pqRootOf(account.pq))) return false;
  if (known && (r.seq <= known.seq || known.revoked.some((pk) => !r.revoked.includes(pk)))) return false;
  lists.set(root, { v: 1, acct: root, seq: r.seq, revoked: r.revoked, sig: r.sig, ...(r.pq ? { pq: r.pq } : {}) });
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
  const account = accountOf(root);
  // Signing in checks Ed25519 only: it reaches this mailbox, not the devices. A browser from before the account's post-quantum root must still
  // get in to ask for its new credential; browsers and devices insist on both signatures themselves.
  if (!account || !isAccountCred(cred) || !credValid(cred, root, "client", revocationsOf(root), null)) return null;
  browsers.delete(cred.pk); browsers.set(cred.pk, { root, label: cred.label });
  if (browsers.size > MAX_BROWSERS) browsers.delete(browsers.keys().next().value!);
  shown.delete(cred.pk); shown.set(cred.pk, { v: 1, acct: root, kind: "client", pk: cred.pk, label: cred.label, iat: cred.iat, sig: cred.sig, ...(cred.pq ? { pq: { pk: cred.pq.pk, sig: cred.pq.sig } } : {}) });
  if (shown.size > MAX_SHOWN) shown.delete(shown.keys().next().value!);
  return { userId: account.user_id, principalId: cred.pk };
}
export const browserLabel = (pk: string) => browsers.get(pk)?.label ?? "";

/** A browser this server has seen the credential of, that was not removed since. */
export function authorized(root: string, pk: string): Session | null {
  const account = accountOf(root);
  if (!account || isRevoked(root, pk)) return null;
  if (browsers.get(pk)?.root === root) return { userId: account.user_id, principalId: pk };
  const before = legacyBrowser(account.user_id, pk); // a tab from before 0.5.15 does not bring its credential along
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
