import { credValid, inboxValid, pqRootValid, type InboxRecord, type PqRoot, type PqRootKey } from "../shared/account.ts";
import { noteRevocations, pqRootOf, recentBrowsers, revocationsOf, type Session } from "./auth.ts";
import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import { legacyAccount } from "./legacy.ts";
import { hit } from "./ratelimit.ts";

/**
 * The recovery copy of an account (shared/account.ts): the public root, and its private half, the post-quantum root's seed and the inbox
 * secret encrypted with a recovery code this server never sees. Signatures are checked only so it does not store garbage. The list of
 * removed keys passes through here too, but is only remembered while the server runs (server/auth.ts).
 */
type Wrapped = { salt: string; iv: string; ct: string };
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
export function isWrapped(v: unknown, maxCiphertext = 1024): v is Wrapped {
  if (!v || typeof v !== "object") return false;
  const { salt, iv, ct } = v as Partial<Wrapped>;
  return typeof salt === "string" && salt.length <= 1024 && B64.test(salt)
    && typeof iv === "string" && iv.length <= 1024 && B64.test(iv)
    && typeof ct === "string" && ct.length <= maxCiphertext && B64.test(ct);
}
// the inbox key (shared/sealbox.ts): its public record signed by the root, and its secret encrypted with the recovery code (unreadable here)
type Inbox = { record: InboxRecord; wrapped: Wrapped };
export const isInbox = (v: unknown, acct: string, pqRoot: PqRootKey): v is Inbox => !!v && typeof v === "object" && inboxValid((v as Inbox).record, acct, pqRoot) && isWrapped((v as Inbox).wrapped, 8192);
// the account's post-quantum root: its record signed by the Ed25519 root, and its seed encrypted with the recovery code (unreadable here)
type Pq = { record: PqRoot; wrapped: Wrapped };
export const isPq = (v: unknown, acct: string): v is Pq => !!v && typeof v === "object" && pqRootValid((v as Pq).record, acct) && isWrapped((v as Pq).wrapped);

type Row = { root_pk: string; wrapped: string; inbox: string | null; pq: string | null };
const row = (userId: string) => db.query<Row, [string]>("SELECT root_pk, wrapped, inbox, pq FROM account_keys WHERE user_id = ?").get(userId);

export async function handleAccountKey(req: Request, s: Session, path: string, ip = ""): Promise<Response | null> {
  if (path === "/api/account/key" && req.method === "GET") {
    const r = row(s.userId);
    if (!r) return json({ rootPk: null, wrapped: null, revoked: null, inbox: null, pq: null });
    // `old`: a browser that has not taken along yet what a server from before 0.5.15 stored
    const before = new URL(req.url).searchParams.has("old") ? { old: legacyAccount(s.userId) } : {};
    return json({ rootPk: r.root_pk, wrapped: JSON.parse(r.wrapped), revoked: revocationsOf(r.root_pk), inbox: JSON.parse(r.inbox ?? "null"), pq: JSON.parse(r.pq ?? "null"), browsers: recentBrowsers(r.root_pk), ...before });
  }
  if (req.method !== "POST" || !path.startsWith("/api/account/key")) return null;
  if (!hit(`acctkey:${s.userId}`, 30, 15 * 60_000)) return err(429, "too many attempts");
  const b = await readJson(req);
  const r = row(s.userId);
  if (!r) return err(409, "this account has no key yet");
  const pqRoot = pqRootOf(r.pq);
  if (path === "/api/account/key/pq") { // an account from before post-quantum signatures turns them on (once): everything its root signed, signed again
    if (r.pq) return err(409, "this account already has post-quantum signatures");
    if (!isPq(b?.pq, r.root_pk)) return err(400, "invalid post-quantum key");
    const { pq, cred: c, inbox: record, revoked: x } = b, pk = pq.record.pk, inbox = r.inbox ? JSON.parse(r.inbox) as Inbox : null, known = revocationsOf(r.root_pk);
    if (!credValid(c, r.root_pk, "client", known, pk) || c.pk !== s.principalId) return err(400, "invalid browser credential");
    if (inbox && (!inboxValid(record, r.root_pk, pk) || record.pub.mlkem !== inbox.record.pub.mlkem || record.pub.x25519 !== inbox.record.pub.x25519)) return err(400, "invalid inbox key");
    if (known && (!x || x.seq <= known.seq || known.revoked.some((k) => !x.revoked?.includes(k)))) return err(409, "the revocation list changed; try again");
    db.query("UPDATE account_keys SET pq = ?, inbox = ? WHERE user_id = ?").run(JSON.stringify(pq), inbox ? JSON.stringify({ ...inbox, record }) : null, s.userId);
    if (x) noteRevocations(r.root_pk, x);
    return json({ ok: true });
  }
  if (path === "/api/account/key/inbox") { // an account made before inbox keys gets one (once): signed by its root
    if (r.inbox) return err(409, "this account already has an inbox key");
    if (!isInbox(b?.inbox, r.root_pk, pqRoot)) return err(400, "invalid inbox key");
    db.query("UPDATE account_keys SET inbox = ? WHERE user_id = ?").run(JSON.stringify(b.inbox), s.userId);
    return json({ ok: true });
  }
  if (path === "/api/account/key/revocations")
    return noteRevocations(r.root_pk, b?.revoked) ? json({ ok: true }) : err(409, "not a newer list of this account's removed keys");
  return null;
}
