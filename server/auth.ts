import { db } from "./db.ts";
import { config } from "./config.ts";
import { sha256, token, safeEqual } from "./crypto.ts";

export const COOKIE = config.secureCookies ? "__Host-doroko_sid" : "doroko_sid";
export type Session = { userId: number; username: string; csrf: string; idHash: string };

export function createSession(userId: number, clientPk: string, ip = "", ua = ""): { sid: string; csrf: string } {
  const sid = token(32), csrf = token(32), now = Date.now();
  db.query("INSERT INTO sessions (id_hash, user_id, csrf, created_at, last_seen, ip, ua, client_pk) VALUES (?,?,?,?,?,?,?,?)")
    .run(sha256(sid), userId, csrf, now, now, ip.slice(0, 64), ua.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200), clientPk);
  return { sid, csrf };
}

export function getSession(req: Request): Session | null {
  const sid = parseCookie(req.headers.get("cookie") ?? "")[COOKIE];
  if (!sid || sid.length > 100) return null;
  const idHash = sha256(sid), now = Date.now();
  const row = db.query<{ user_id: number; username: string; csrf: string; created_at: number; last_seen: number }, [string]>(
    `SELECT s.user_id, u.username, s.csrf, s.created_at, s.last_seen
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.client_pk IS NOT NULL`).get(idHash);
  if (!row) return null;
  if (now - row.created_at > config.sessionAbsoluteMs || now - row.last_seen > config.sessionIdleMs) {
    db.query("DELETE FROM sessions WHERE id_hash = ?").run(idHash);
    return null;
  }
  db.query("UPDATE sessions SET last_seen = ? WHERE id_hash = ?").run(now, idHash);
  return { userId: row.user_id, username: row.username, csrf: row.csrf, idHash };
}

export const destroySession = (idHash: string) => db.query("DELETE FROM sessions WHERE id_hash = ?").run(idHash);

export function csrfOk(req: Request, s: Session): boolean {
  const h = req.headers.get("x-csrf-token") ?? "";
  return safeEqual(h, s.csrf);
}

export function sessionCookie(sid: string): string {
  const base = `${COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${config.sessionAbsoluteMs / 1000}`;
  return config.secureCookies ? base + "; Secure" : base;
}
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` + (config.secureCookies ? "; Secure" : "");

function parseCookie(h: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of h.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

setInterval(() => {
  const now = Date.now();
  db.query("DELETE FROM sessions WHERE created_at < ? OR last_seen < ?").run(now - config.sessionAbsoluteMs, now - config.sessionIdleMs);
  db.query("DELETE FROM enroll_tokens WHERE expires_at < ?").run(now);
}, 60_000).unref();
