import { db } from "./db.ts";
import { sawActivity } from "./usage.ts";

/**
 * Per-user security activity log: sign-ins, identity and session changes, and device lifecycle. Visible
 * only to that user (Account page). Never record secrets, tokens, prompts or file contents here. Capped per user so it
 * cannot grow without bound.
 */
db.run(`CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, user_id TEXT NOT NULL,
  event TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT ''
)`);
db.run("CREATE INDEX IF NOT EXISTS audit_user ON audit (user_id, id)");

const KEEP = 1000;
let n = 0;

export function audit(userId: string, event: string, detail = "", ip = "") {
  sawActivity(userId, event, ip); // its name only, never the detail
  try {
    const clean = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, max);
    db.query("INSERT INTO audit (ts, user_id, event, detail, ip) VALUES (?,?,?,?,?)").run(Date.now(), userId, clean(event, 40), clean(detail, 200), clean(ip, 64));
    if (++n % 50 === 0) db.query("DELETE FROM audit WHERE user_id = ? AND id <= (SELECT MAX(id) FROM audit WHERE user_id = ?) - ?").run(userId, userId, KEEP);
  } catch {} // auditing must never break the request it describes
}

export type AuditRow = { id: number; ts: number; event: string; detail: string; ip: string };
export const recentAudit = (userId: string, limit = 100): AuditRow[] =>
  db.query<AuditRow, [string, number]>("SELECT id, ts, event, detail, ip FROM audit WHERE user_id = ? ORDER BY id DESC LIMIT ?").all(userId, limit);
