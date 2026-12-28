import { credValid, verifySig } from "../shared/account.ts";
import { identityText } from "../shared/identity.ts";
import { admitBrowser, newChallenge, pqRootRecord, revocationsOf, takeChallenge, userIdOf } from "./auth.ts";
import { legacyByLocator } from "./legacy.ts";
import { take } from "./recovery.ts";
import { sawActivity } from "./usage.ts";
import { config } from "./config.ts";
import { sha256 } from "./crypto.ts";
import { err, json, readJson } from "./http.ts";
import { handlePair } from "./pair.ts";
import { hit } from "./ratelimit.ts";

const hex = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);

export async function identity(req: Request, path: string, ip: string) {
  if (req.method !== "POST") return err(405, "POST required");
  const action = path.slice("/api/identity/".length);
  const b = await readJson(req);
  if (!b || typeof b !== "object") return err(400, "Invalid request");
  if (["request", "status", "proof", "cancel"].includes(action)) {
    if (!hex(b.rootPk) || !hex(b.secret)) return err(400, "Invalid pairing request");
    if (!hit("pair-ip:" + ip, 180, 60_000)) return err(429, "Too many requests");
    // Requester capability only. Approval routes always require an authenticated browser.
    return await handlePair(req, { userId: userIdOf(b.rootPk), principalId: sha256(b.secret) },
      "/api/account/pair/" + action, ip, b) ?? err(404, "Unknown request");
  }
  const limit = action === "challenge" ? hit("challenge:" + ip, 80, 10_000) : hit("identity:" + ip, 90, 60_000);
  if (!limit) return err(429, "Too many attempts");
  if (action === "recover") {
    if (!hex(b.locator)) return err(400, "Invalid locator");
    const key = legacyByLocator(b.locator); // only what a server from before 0.5.16 stored
    if (key && !key.pq) { const record = pqRootRecord(key.rootPk); if (record) key.pq = { record }; } // turned on since: that copy does not bring it back
    return key ? json({ ...key, revoked: revocationsOf(key.rootPk) }) : err(404, "This server has no copy of your account.");
  }
  if (action === "handover") { // what one of the owner's devices left for this browser
    const sealed = take(b.id);
    return sealed ? json({ sealed }) : err(404, "Nothing is waiting under that code. It works once and for ten minutes: run doroko account recover on the device again.");
  }
  const now = Date.now();
  if (action === "challenge") {
    const nonce = newChallenge(now);
    return nonce ? json({ nonce }) : err(429, "Try again shortly");
  }
  if (action !== "finish") return err(404, "Unknown request");
  const { nonce, rootPk, cred, sig } = b;
  if (!takeChallenge(nonce, now) || !hex(rootPk)) return err(403, "Expired challenge");
  if (typeof sig !== "string" || !credValid(cred, rootPk, "client", revocationsOf(rootPk), null) || !verifySig(cred.pk, identityText(config.origin, nonce, rootPk, cred.pk), sig))
    return err(403, "Browser credential invalid or revoked");
  // A page from before 0.5.16 expects this server to keep the recovery copy: an account made that way could not be recovered.
  if (b.create !== undefined && b.create !== true) return err(409, "Doroko was updated. Reload this page, then create the account.");
  if (b.create && !hit("create:" + ip, 10, 900_000)) return err(429, "Too many new identities");
  const session = admitBrowser(rootPk, cred);
  if (!session) return err(403, "Browser credential invalid or revoked");
  const uid = session.userId;
  if (b.create) sawActivity(uid, "account_key_created", ip);
  sawActivity(uid, "login", ip);
  return json({ ok: true });
}
