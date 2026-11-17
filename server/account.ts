import { db } from "./db.ts";
import { hit } from "./ratelimit.ts";
import { err, json, readJson } from "./http.ts";
import { newRecoveryCodes, type Session } from "./auth.ts";
import { audit, recentAudit } from "./audit.ts";
import { open, seal } from "./secrets.ts";
import { newSecret, otpauth, verify } from "./totp.ts";

const MIN_PW = 12;

export async function handleAccount(req: Request, s: Session, path: string, ip = ""): Promise<Response | null> {
  const method = req.method;
  const user = db.query<{ pw_hash: string; totp_secret: string | null; totp_step: number; totp_pending: string | null }, [number]>(
    "SELECT pw_hash, totp_secret, totp_step, totp_pending FROM users WHERE id = ?").get(s.userId)!;

  if (path === "/api/account" && method === "GET") {
    const sessions = db.query<any, [number]>(
      "SELECT substr(id_hash,1,16) AS id, id_hash, created_at, last_seen, ip, ua FROM sessions WHERE user_id = ? ORDER BY last_seen DESC").all(s.userId)
      .map((r) => ({ id: r.id, createdAt: r.created_at, lastSeen: r.last_seen, ip: r.ip, ua: r.ua, current: r.id_hash === s.idHash }));
    return json({ username: s.username, totp: !!user.totp_secret, sessions });
  }
  if (path === "/api/account/audit" && method === "GET") return json(recentAudit(s.userId, 100));
  if (method !== "POST") return null;
  const b = await readJson(req);

  if (path === "/api/account/password") {
    if (!hit(`pw:${s.userId}`, 10, 15 * 60_000)) return err(429, "too many attempts");
    if (typeof b?.current !== "string" || typeof b?.next !== "string") return err(400, "invalid request");
    if (!(await Bun.password.verify(b.current, user.pw_hash))) return err(403, "current password is wrong");
    if (b.next.length < MIN_PW || b.next.length > 256) return err(400, `new password must be ${MIN_PW}-256 characters`);
    const hash = await Bun.password.hash(b.next, { algorithm: "argon2id" });
    db.query("UPDATE users SET pw_hash = ? WHERE id = ?").run(hash, s.userId);
    db.query("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(s.userId, s.idHash); // sign out everywhere else
    audit(s.userId, "password_changed", "other sessions signed out", ip);
    return json({ ok: true });
  }

  if (path === "/api/account/sessions/revoke") {
    if (b?.id === "others") db.query("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(s.userId, s.idHash);
    else if (typeof b?.id === "string" && /^[0-9a-f]{16}$/.test(b.id))
      db.query("DELETE FROM sessions WHERE user_id = ? AND substr(id_hash,1,16) = ? AND id_hash != ?").run(s.userId, b.id, s.idHash);
    else return err(400, "invalid request");
    audit(s.userId, "session_revoked", b.id === "others" ? "all other sessions" : "one session", ip);
    return json({ ok: true });
  }

  if (path === "/api/account/totp/setup") {
    if (user.totp_secret) return err(409, "2FA already enabled");
    const secret = newSecret();
    db.query("UPDATE users SET totp_pending = ? WHERE id = ?").run(seal(secret), s.userId);
    return json({ secret, uri: otpauth(s.username, secret) });
  }
  if (path === "/api/account/totp/enable") {
    if (!hit(`totp:${s.userId}`, 10, 15 * 60_000)) return err(429, "too many attempts");
    if (!user.totp_pending || typeof b?.code !== "string") return err(400, "start setup first");
    const step = verify(open(user.totp_pending), b.code, 0);
    if (step === null) return err(403, "wrong code");
    db.query("UPDATE users SET totp_secret = ?, totp_step = ?, totp_pending = NULL WHERE id = ?").run(user.totp_pending, step, s.userId);
    db.query("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(s.userId, s.idHash);
    audit(s.userId, "totp_enabled", "recovery codes issued", ip);
    return json({ ok: true, recoveryCodes: newRecoveryCodes(s.userId) });
  }
  if (path === "/api/account/totp/disable") {
    if (!hit(`totp:${s.userId}`, 10, 15 * 60_000)) return err(429, "too many attempts");
    if (!user.totp_secret || typeof b?.password !== "string" || typeof b?.code !== "string") return err(400, "invalid request");
    if (!(await Bun.password.verify(b.password, user.pw_hash))) return err(403, "password is wrong");
    const step = verify(open(user.totp_secret), b.code, user.totp_step);
    if (step === null) return err(403, "wrong code");
    db.query("UPDATE users SET totp_secret = NULL, totp_step = 0, recovery = '[]' WHERE id = ?").run(s.userId);
    audit(s.userId, "totp_disabled", "", ip);
    return json({ ok: true });
  }
  return null;
}
