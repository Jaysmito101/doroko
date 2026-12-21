import { credValid, verifySig } from "../shared/account.ts";
import { creationText, identityText } from "../shared/identity.ts";
import { createSession, sessionCookie } from "./auth.ts";
import { isInbox, isWrapped } from "./accountkey.ts";
import { audit } from "./audit.ts";
import { config } from "./config.ts";
import { sha256, token } from "./crypto.ts";
import { db, legacyUsers } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import { handlePair } from "./pair.ts";
import { hit } from "./ratelimit.ts";

db.run("CREATE INDEX IF NOT EXISTS identity_root ON account_keys(root_pk)");
db.run("CREATE UNIQUE INDEX IF NOT EXISTS identity_locator ON account_keys(locator)");

const challenges = new Map<string, number>();
const hex = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
type Key = { user_id: number; root_pk: string; wrapped: string; inbox: string | null; revoked: string | null };
const byRoot = (root: string) => db.query<Key, [string]>("SELECT * FROM account_keys WHERE root_pk=?").get(root);

export async function identity(req: Request, path: string, ip: string) {
  if (req.method !== "POST") return err(405, "POST required");
  const action = path.slice("/api/identity/".length);
  const b = await readJson(req);
  if (!b || typeof b !== "object") return err(400, "Invalid request");
  if (["request", "status", "proof", "cancel"].includes(action)) {
    if (!hex(b.rootPk) || !hex(b.secret)) return err(400, "Invalid pairing request");
    if (!hit("pair-ip:" + ip, 180, 60_000)) return err(429, "Too many requests");
    const key = byRoot(b.rootPk);
    if (!key) return err(404, "Unknown identity");
    // Requester capability only. Approval routes always require a dashboard session.
    return await handlePair(req, { userId: key.user_id, idHash: sha256(b.secret), username: "", csrf: "" },
      "/api/account/pair/" + action, ip, b) ?? err(404, "Unknown request");
  }
  if (!hit("identity:" + ip, 90, 60_000)) return err(429, "Too many attempts");
  if (action === "recover") {
    if (!hex(b.locator)) return err(400, "Invalid locator");
    const key = db.query<Key, [string]>("SELECT * FROM account_keys WHERE locator=?").get(b.locator)
      ?? (typeof b.legacy === "string" && b.legacy.length <= 64 && b.legacy
        ? db.query<Key, [string]>("SELECT k.* FROM account_keys k JOIN users u ON u.id=k.user_id WHERE u.username=? AND k.locator IS NULL").get(b.legacy) : null);
    if (!key) return err(404, "Check your recovery code. For older identities also enter the original username.");
    return json({ rootPk: key.root_pk, wrapped: JSON.parse(key.wrapped), inbox: JSON.parse(key.inbox ?? "null"), revoked: JSON.parse(key.revoked ?? "null") });
  }
  const now = Date.now();
  if (action === "challenge") {
    for (const [n, expiry] of challenges) if (expiry <= now) challenges.delete(n);
    if (challenges.size >= 4096) return err(429, "Try again shortly");
    const nonce = token();
    challenges.set(nonce, now + 60_000);
    return json({ nonce });
  }
  if (action !== "finish") return err(404, "Unknown request");
  const { nonce, rootPk, cred, sig, create } = b;
  const expiry = challenges.get(nonce);
  challenges.delete(nonce);
  if (!expiry || expiry <= now || !hex(rootPk)) return err(403, "Expired challenge");
  let key = byRoot(rootPk);
  if (!credValid(cred, rootPk, "client", JSON.parse(key?.revoked ?? "null")) ||
      typeof sig !== "string" || !verifySig(cred.pk, identityText(config.origin, nonce, rootPk, cred.pk), sig))
    return err(403, "Browser credential invalid or revoked");
  if (create) {
    if (create.claim !== undefined && (typeof create.claim !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(create.claim))) return err(400, "Invalid migration link");
    const { locator, wrapped, inbox, signature } = create;
    if (!hit("create:" + ip, 10, 900_000)) return err(429, "Too many new identities");
    if (key || !hex(locator) || !isWrapped(wrapped) || !isInbox(inbox, rootPk) ||
        typeof signature !== "string" || !verifySig(rootPk, creationText(config.origin, nonce, locator, wrapped, inbox, create.claim), signature))
      return err(403, "Invalid identity creation");
    const claim = typeof create.claim === "string" ? db.query<{user_id: number}, [string, number]>(
      "SELECT user_id FROM identity_claims WHERE digest=? AND expires>? AND user_id NOT IN (SELECT user_id FROM account_keys)"
    ).get(sha256(create.claim), now) : null;
    if (create.claim !== undefined && !claim) return err(403, "Invalid or expired migration link");
    if (db.query("SELECT 1 FROM account_keys WHERE locator=?").get(locator)) return err(409, "Identity already exists");
    db.transaction(() => {
      const name = "id-" + rootPk.slice(0, 24);
      const uid = claim?.user_id ?? (legacyUsers
        ? db.query("INSERT INTO users(username,pw_hash,created_at) VALUES(?,?,?)").run(name, "", now)
        : db.query("INSERT INTO users(username,created_at) VALUES(?,?)").run(name, now)).lastInsertRowid;
      if (claim) db.query("DELETE FROM identity_claims WHERE user_id=?").run(uid);
      db.query("INSERT INTO account_keys(user_id,root_pk,wrapped,inbox,locator,created_at) VALUES(?,?,?,?,?,?)")
        .run(uid, rootPk, JSON.stringify(wrapped), JSON.stringify(inbox), locator, now);
    })();
    key = byRoot(rootPk);
  }
  if (!key) return err(403, "Unknown identity");
  const uid = key.user_id;
  const existing = db.query("SELECT 1 FROM account_creds WHERE user_id=? AND pk=?").get(uid, cred.pk);
  if (!existing) {
    if (db.query("SELECT 1 FROM account_creds WHERE user_id=? LIMIT 1 OFFSET 199").get(uid)) return err(409, "Credential limit reached");
    db.query("INSERT INTO account_creds(user_id,pk,cred,at) VALUES(?,?,?,?)").run(uid, cred.pk, JSON.stringify(cred), now);
  }
  const { sid } = createSession(uid, cred.pk, ip, req.headers.get("user-agent") ?? "");

  if (create) audit(uid, "account_key_created", cred.label, ip);
  audit(uid, "login", cred.label, ip);
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(sid) });
}
