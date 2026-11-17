import { db } from "./db.ts";
import { config } from "./config.ts";
import { sha256, token, safeEqual } from "./crypto.ts";
import { randomBytes } from "node:crypto";
import { audit } from "./audit.ts";
import { open } from "./secrets.ts";
import { verify as totpVerify } from "./totp.ts";

export const COOKIE = config.secureCookies ? "__Host-doroko_sid" : "doroko_sid";
export type Session = { userId: number; username: string; csrf: string; idHash: string };

// Precomputed so unknown-user logins cost the same as real ones (no user enumeration by timing).
const dummyHash = await Bun.password.hash("dummy-password-for-timing", { algorithm: "argon2id" });

export type LoginResult = { status: "ok"; uid: number } | { status: "totp" } | { status: "fail" };

function recordFailure(id: number, failed: number) {
  failed += 1;
  // Exponential lockout after 5 failures, capped at 1 hour.
  const lock = failed >= 5 ? Date.now() + Math.min(3600_000, 30_000 * 2 ** (failed - 5)) : 0;
  db.query("UPDATE users SET failed = ?, locked_until = ? WHERE id = ?").run(failed, lock, id);
}

/** Generate 8 single-use recovery codes; stores only their hashes and returns the plaintext once. */
export function newRecoveryCodes(userId: number): string[] {
  const codes = Array.from({ length: 8 }, () => { const t = randomBytes(6).toString("hex"); return `${t.slice(0, 6)}-${t.slice(6)}`; });
  db.query("UPDATE users SET recovery = ? WHERE id = ?").run(JSON.stringify(codes.map((c) => sha256(c))), userId);
  return codes;
}

function useRecoveryCode(userId: number, input: string): boolean {
  const h = sha256(input.trim().toLowerCase());
  const row = db.query<{ recovery: string }, [number]>("SELECT recovery FROM users WHERE id = ?").get(userId);
  const list: string[] = JSON.parse(row?.recovery ?? "[]");
  let match = -1;
  list.forEach((x, i) => { if (safeEqual(x, h)) match = i; }); // scan all entries, no early exit
  if (match < 0) return false;
  list.splice(match, 1);
  db.query("UPDATE users SET recovery = ? WHERE id = ?").run(JSON.stringify(list), userId);
  audit(userId, "recovery_code_used", `${list.length} left`);
  return true;
}

export async function login(username: string, password: string, code?: string): Promise<LoginResult> {
  const u = db.query<{ id: number; pw_hash: string; failed: number; locked_until: number; totp_secret: string | null; totp_step: number }, [string]>(
    "SELECT id, pw_hash, failed, locked_until, totp_secret, totp_step FROM users WHERE username = ?").get(username);
  const ok = await Bun.password.verify(password, u?.pw_hash ?? dummyHash);
  if (!u || u.locked_until > Date.now()) return { status: "fail" }; // locked: reject even correct passwords
  if (!ok) { recordFailure(u.id, u.failed); return { status: "fail" }; }
  if (u.totp_secret) {
    if (!code) return { status: "totp" };
    if (/^[0-9]{6}$/.test(code)) {
      const step = totpVerify(open(u.totp_secret), code, u.totp_step);
      if (step === null) { recordFailure(u.id, u.failed); return { status: "fail" }; }
      db.query("UPDATE users SET totp_step = ? WHERE id = ?").run(step, u.id); // one-time use: blocks replay
    } else if (!useRecoveryCode(u.id, code)) { recordFailure(u.id, u.failed); return { status: "fail" }; }
  }
  db.query("UPDATE users SET failed = 0, locked_until = 0 WHERE id = ?").run(u.id);
  return { status: "ok", uid: u.id };
}

export function createSession(userId: number, ip = "", ua = ""): { sid: string; csrf: string } {
  const sid = token(32), csrf = token(32), now = Date.now();
  db.query("INSERT INTO sessions (id_hash, user_id, csrf, created_at, last_seen, ip, ua) VALUES (?,?,?,?,?,?,?)")
    .run(sha256(sid), userId, csrf, now, now, ip.slice(0, 64), ua.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200));
  return { sid, csrf };
}

export function getSession(req: Request): Session | null {
  const sid = parseCookie(req.headers.get("cookie") ?? "")[COOKIE];
  if (!sid || sid.length > 100) return null;
  const idHash = sha256(sid), now = Date.now();
  const row = db.query<{ user_id: number; username: string; csrf: string; created_at: number; last_seen: number }, [string]>(
    `SELECT s.user_id, u.username, s.csrf, s.created_at, s.last_seen
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`).get(idHash);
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
  db.query("DELETE FROM enroll_tokens WHERE expires_at < ? OR used = 1").run(now);
}, 60_000).unref();
