import { credValid, verifySig } from "../shared/account.ts";
import { creationText, identityText } from "../shared/identity.ts";
import { challenges } from "./auth.ts";
import { isInbox, isPq, isWrapped } from "./accountkey.ts";
import { audit } from "./audit.ts";
import { config } from "./config.ts";
import { sha256, token } from "./crypto.ts";
import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import { handlePair } from "./pair.ts";
import { hit } from "./ratelimit.ts";

db.run("CREATE UNIQUE INDEX IF NOT EXISTS identity_locator ON account_keys(locator)");


const hex = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
type Key = { user_id: string; root_pk: string; wrapped: string; inbox: string | null; revoked: string | null; pq: string | null };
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
    // Requester capability only. Approval routes always require an authenticated browser.
    return await handlePair(req, { userId: key.user_id, principalId: sha256(b.secret) },
      "/api/account/pair/" + action, ip, b) ?? err(404, "Unknown request");
  }
  const limit = action === "challenge" ? hit("challenge:" + ip, 80, 10_000) : hit("identity:" + ip, 90, 60_000);
  if (!limit) return err(429, "Too many attempts");
  if (action === "recover") {
    if (!hex(b.locator)) return err(400, "Invalid locator");
    const key = db.query<Key, [string]>("SELECT * FROM account_keys WHERE locator=?").get(b.locator);
    if (!key) return err(404, "Check your recovery code.");
    return json({ rootPk: key.root_pk, wrapped: JSON.parse(key.wrapped), inbox: JSON.parse(key.inbox ?? "null"), revoked: JSON.parse(key.revoked ?? "null"), pq: JSON.parse(key.pq ?? "null") });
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
  // Signing in checks Ed25519 only: it reaches this mailbox, not the devices. A browser from before the account's post-quantum root must still
  // get in to ask for its new credential; browsers and devices insist on both signatures themselves.
  if (!credValid(cred, rootPk, "client", JSON.parse(key?.revoked ?? "null"), null) ||
      typeof sig !== "string" || !verifySig(cred.pk, identityText(config.origin, nonce, rootPk, cred.pk), sig))
    return err(403, "Browser credential invalid or revoked");
  if (create) {
    const { locator, wrapped, inbox, pq, signature } = create;
    if (!hit("create:" + ip, 10, 900_000)) return err(429, "Too many new identities");
    if (key || !hex(locator) || !isWrapped(wrapped) || (pq !== undefined && !isPq(pq, rootPk)) || !isInbox(inbox, rootPk, pq?.record.pk ?? null) ||
        typeof signature !== "string" || !verifySig(rootPk, creationText(config.origin, nonce, locator, wrapped, inbox), signature))
      return err(403, "Invalid identity creation");
    // Hash the canonical lowercase hex public key. A conflict never signs into another root.
    const inserted = db.query(`INSERT INTO account_keys(user_id,root_pk,wrapped,inbox,locator,created_at,pq)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(sha256(rootPk), rootPk, JSON.stringify(wrapped), JSON.stringify(inbox), locator, now, pq ? JSON.stringify(pq) : null);
    if (!inserted.changes) return err(409, "Identity already exists");
    key = byRoot(rootPk);
  }
  if (!key) return err(403, "Unknown identity");
  const uid = key.user_id;
  const existing = db.query("SELECT 1 FROM account_creds WHERE user_id=? AND pk=?").get(uid, cred.pk);
  if (!existing) {
    if (db.query("SELECT 1 FROM account_creds WHERE user_id=? LIMIT 1 OFFSET 199").get(uid)) return err(409, "Credential limit reached");
    db.query("INSERT INTO account_creds(user_id,pk,cred,at) VALUES(?,?,?,?)").run(uid, cred.pk, JSON.stringify(cred), now);
  }
  if (create) audit(uid, "account_key_created", cred.label, ip);
  audit(uid, "login", cred.label, ip);
  return json({ ok: true });
}
