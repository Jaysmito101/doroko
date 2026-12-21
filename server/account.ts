import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import type { Session } from "./auth.ts";
import { audit, recentAudit } from "./audit.ts";
export async function handleAccount(req: Request, s: Session, path: string, ip = ""): Promise<Response | null> {
  const method = req.method;
  const user = db.query<{ is_admin: number }, [number]>(
    "SELECT is_admin FROM users WHERE id = ?").get(s.userId)!;

  if (path === "/api/account" && method === "GET") {
    const sessions = db.query<any, [number]>(
      "SELECT substr(id_hash,1,16) AS id, id_hash, created_at, last_seen, ip, ua FROM sessions WHERE user_id = ? ORDER BY last_seen DESC").all(s.userId)
      .map((r) => ({ id: r.id, createdAt: r.created_at, lastSeen: r.last_seen, ip: r.ip, ua: r.ua, current: r.id_hash === s.idHash }));
    return json({ username: s.username, isAdmin: !!user.is_admin, sessions });
  }
  if (path === "/api/account/audit" && method === "GET") return json(recentAudit(s.userId, 100));
  if (method !== "POST") return null;
  const b = await readJson(req);

  if (path === "/api/account/sessions/revoke") {
    if (b?.id === "others") db.query("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(s.userId, s.idHash);
    else if (typeof b?.id === "string" && /^[0-9a-f]{16}$/.test(b.id))
      db.query("DELETE FROM sessions WHERE user_id = ? AND substr(id_hash,1,16) = ? AND id_hash != ?").run(s.userId, b.id, s.idHash);
    else return err(400, "invalid request");
    audit(s.userId, "session_revoked", b.id === "others" ? "all other sessions" : "one session", ip);
    return json({ ok: true });
  }

  return null;
}
