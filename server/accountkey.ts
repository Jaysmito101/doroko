import { verifySig } from "../shared/account.ts";
import { forgetText } from "../shared/recovery.ts";
import { notePqRoot, noteRevocations, pqRootRecord, recentBrowsers, revocationsOf, rootOf, type Session } from "./auth.ts";
import { config } from "./config.ts";
import { err, json, readJson } from "./http.ts";
import { forgetLegacyAccount, legacyAccount, legacyKey } from "./legacy.ts";
import { hit } from "./ratelimit.ts";
import { sawActivity } from "./usage.ts";

/**
 * What this server can tell a browser about its account: only what the account's own browsers and devices brought along since it started
 * (server/auth.ts). The recovery copy is theirs too (shared/recovery.ts): `wrapped`, `inbox` and `pq` are what a server from before 0.5.16
 * stored of it, for a browser to take along, until the owner deletes it.
 */
export async function handleAccountKey(req: Request, s: Session, path: string, ip = ""): Promise<Response | null> {
  if (!path.startsWith("/api/account/key")) return null;
  const root = rootOf(s.userId);
  if (!root) return err(401, "unknown account");
  if (path === "/api/account/key" && req.method === "GET") {
    const stored = legacyKey(s.userId), record = pqRootRecord(root);
    // `old`: a browser that has not taken along yet what a server from before 0.5.15 stored
    const before = new URL(req.url).searchParams.has("old") ? { old: legacyAccount(s.userId) } : {};
    return json({ rootPk: root, wrapped: stored?.wrapped ?? null, inbox: stored?.inbox ?? null, pq: stored?.pq ?? (record ? { record } : null),
      revoked: revocationsOf(root), browsers: recentBrowsers(root), ...before });
  }
  if (req.method !== "POST") return null;
  if (!hit(`acctkey:${s.userId}`, 30, 15 * 60_000)) return err(429, "too many attempts");
  const b = await readJson(req);
  if (path === "/api/account/key/pq") // an account from before post-quantum signatures turned them on: its other browsers hear of it here
    return notePqRoot(root, b?.record) ? json({ ok: true }) : err(409, "this account already has another post-quantum key");
  if (path === "/api/account/key/revocations")
    return noteRevocations(root, b?.revoked) ? json({ ok: true }) : err(409, "not a newer list of this account's removed keys");
  if (path === "/api/account/key/forget") { // the account key's word, not just any browser's
    if (typeof b?.sig !== "string" || !verifySig(root, forgetText(config.origin, root), b.sig)) return err(403, "this needs the account key");
    if (forgetLegacyAccount(s.userId)) sawActivity(s.userId, "account_forgotten", ip);
    return json({ ok: true });
  }
  return null;
}
