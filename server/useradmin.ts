import { db } from "./db.ts";
import { config } from "./config.ts";
import { sha256, token } from "./crypto.ts";

export const PASSWORD_SETUP_TTL_MS = 24 * 60 * 60_000;

export function validUsername(name: string) {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name);
}

function setupUrl(secret: string) {
  return `${config.origin}/#/setup?token=${encodeURIComponent(secret)}`;
}

export async function createPendingUser(username: string, admin = false) {
  const secret = token(32);
  const expiresAt = Date.now() + PASSWORD_SETUP_TTL_MS;
  const placeholderHash = await Bun.password.hash(token(32), { algorithm: "argon2id" });
  db.query(`INSERT INTO users (username, pw_hash, is_admin, password_setup_hash, password_setup_expires, created_at)
    VALUES (?,?,?,?,?,?)`).run(username, placeholderHash, admin ? 1 : 0, sha256(secret), expiresAt, Date.now());
  return { setupUrl: setupUrl(secret), expiresAt };
}

/** Issue a single-use password setup link and immediately invalidate the old password and sessions. */
export async function issuePasswordSetup(userId: number) {
  const secret = token(32);
  const expiresAt = Date.now() + PASSWORD_SETUP_TTL_MS;
  const placeholderHash = await Bun.password.hash(token(32), { algorithm: "argon2id" });
  const result = db.query(`UPDATE users SET pw_hash = ?, password_setup_hash = ?, password_setup_expires = ?, failed = 0, locked_until = 0
    WHERE id = ?`).run(placeholderHash, sha256(secret), expiresAt, userId);
  if (!result.changes) return null;
  db.query("DELETE FROM sessions WHERE user_id = ?").run(userId);
  return { setupUrl: setupUrl(secret), expiresAt };
}
