import { credValid, inboxValid, isAccountCred, revocationsValid, type AccountCred, type InboxRecord, type Revocations } from "../shared/account.ts";
import type { Session } from "./auth.ts";
import { audit } from "./audit.ts";
import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import { hit } from "./ratelimit.ts";

/**
 * Storage for the account key (shared/account.ts). The server is a mailbox here: it keeps the public root, the root's private half
 * encrypted with a recovery code it never sees, the credentials the root signed and its revocation list, and checks signatures only so it
 * does not store garbage. Nothing here grants access: devices and browsers verify everything against the root themselves.
 */
type Wrapped = { salt: string; iv: string; ct: string };
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
function isWrapped(v: unknown, maxCiphertext = 1024): v is Wrapped {
  if (!v || typeof v !== "object") return false;
  const { salt, iv, ct } = v as Partial<Wrapped>;
  return typeof salt === "string" && salt.length <= 1024 && B64.test(salt)
    && typeof iv === "string" && iv.length <= 1024 && B64.test(iv)
    && typeof ct === "string" && ct.length <= maxCiphertext && B64.test(ct);
}
const HEX32 = /^[0-9a-f]{64}$/;
// the inbox key (shared/sealbox.ts): its public record signed by the root, and its secret encrypted with the recovery code (unreadable here)
try { db.run("ALTER TABLE account_keys ADD COLUMN inbox TEXT"); } catch { /* already there */ }
type Inbox = { record: InboxRecord; wrapped: Wrapped };
const isInbox = (v: unknown, acct: string): v is Inbox => !!v && typeof v === "object" && inboxValid((v as Inbox).record, acct) && isWrapped((v as Inbox).wrapped, 8192);
const MAX_CREDS = 200;

type Row = { root_pk: string; wrapped: string; revoked: string | null; inbox: string | null };
const row = (userId: number) => db.query<Row, [number]>("SELECT root_pk, wrapped, revoked, inbox FROM account_keys WHERE user_id = ?").get(userId);

async function passwordOk(userId: number, password: unknown) {
  if (typeof password !== "string" || password.length > 256) return false;
  const u = db.query<{ pw_hash: string }, [number]>("SELECT pw_hash FROM users WHERE id = ?").get(userId);
  return !!u && await Bun.password.verify(password, u.pw_hash);
}

export async function handleAccountKey(req: Request, s: Session, path: string, ip = ""): Promise<Response | null> {
  if (path === "/api/account/key" && req.method === "GET") {
    const r = row(s.userId);
    const creds = db.query<{ cred: string }, [number]>("SELECT cred FROM account_creds WHERE user_id = ? ORDER BY at").all(s.userId).map((x) => JSON.parse(x.cred) as AccountCred);
    return json({ rootPk: r?.root_pk ?? null, wrapped: r ? JSON.parse(r.wrapped) : null, creds, revoked: r?.revoked ? JSON.parse(r.revoked) as Revocations : null, inbox: r?.inbox ? JSON.parse(r.inbox) as Inbox : null });
  }
  if (req.method !== "POST" || !path.startsWith("/api/account/key")) return null;
  if (!hit(`acctkey:${s.userId}`, 30, 15 * 60_000)) return err(429, "too many attempts");
  const b = await readJson(req);
  // create: once per account, with the password (a session alone cannot set the key that decides who reaches the devices)
  if (path === "/api/account/key") {
    if (row(s.userId)) return err(409, "this account already has a key; reset it first");
    if (!(await passwordOk(s.userId, b?.password))) return err(403, "password is wrong");
    if (typeof b?.rootPk !== "string" || !HEX32.test(b.rootPk) || !isWrapped(b?.wrapped)) return err(400, "invalid request");
    if (b.inbox !== undefined && !isInbox(b.inbox, b.rootPk)) return err(400, "invalid inbox key");
    db.query("INSERT INTO account_keys (user_id, root_pk, wrapped, revoked, inbox, created_at) VALUES (?, ?, ?, NULL, ?, ?)").run(s.userId, b.rootPk, JSON.stringify(b.wrapped), b.inbox ? JSON.stringify(b.inbox) : null, Date.now());
    audit(s.userId, "account_key_created", "", ip);
    return json({ ok: true });
  }
  if (path === "/api/account/key/reset") {
    if (!(await passwordOk(s.userId, b?.password))) return err(403, "password is wrong");
    db.query("DELETE FROM account_keys WHERE user_id = ?").run(s.userId);
    db.query("DELETE FROM account_creds WHERE user_id = ?").run(s.userId);
    audit(s.userId, "account_key_reset", "", ip);
    return json({ ok: true });
  }
  const r = row(s.userId);
  if (!r) return err(409, "this account has no key yet");
  const revoked = r.revoked ? JSON.parse(r.revoked) as Revocations : null;
  if (path === "/api/account/key/creds") {
    const c = b?.cred;
    if (!isAccountCred(c) || !credValid(c, r.root_pk, c.kind, revoked)) return err(400, "not a credential of this account's key");
    const n = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM account_creds WHERE user_id = ?").get(s.userId)!.n;
    if (n >= MAX_CREDS && !db.query("SELECT 1 FROM account_creds WHERE user_id = ? AND pk = ?").get(s.userId, c.pk)) {
      return err(409, `at most ${MAX_CREDS} credentials`);
    }
    db.query("INSERT OR REPLACE INTO account_creds (user_id, pk, cred, at) VALUES (?, ?, ?, ?)").run(s.userId, c.pk, JSON.stringify(c), Date.now());
    audit(s.userId, c.kind === "device" ? "account_device_authorized" : "account_browser_trusted", c.label, ip);
    return json({ ok: true });
  }
  if (path === "/api/account/key/inbox") { // an account made before inbox keys gets one (once): signed by its root
    if (r.inbox) return err(409, "this account already has an inbox key");
    if (!isInbox(b?.inbox, r.root_pk)) return err(400, "invalid inbox key");
    db.query("UPDATE account_keys SET inbox = ? WHERE user_id = ?").run(JSON.stringify(b.inbox), s.userId);
    audit(s.userId, "account_inbox_key_created", "", ip);
    return json({ ok: true });
  }
  if (path === "/api/account/key/revocations") {
    const x = b?.revoked;
    if (!revocationsValid(x, r.root_pk)) return err(400, "not a revocation list of this account's key");
    if (revoked && x.seq <= revoked.seq) return err(409, "a newer revocation list is already stored");
    db.query("UPDATE account_keys SET revoked = ? WHERE user_id = ?").run(JSON.stringify(x), s.userId);
    audit(s.userId, "account_key_revoked", `${x.revoked.length} revoked`, ip);
    return json({ ok: true });
  }
  return null;
}
