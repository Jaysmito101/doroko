import { db } from "./db.ts";

/**
 * Per-user security activity log: sign-ins (and failures), password / 2FA / session changes, device lifecycle and every
 * state-changing action sent to a device. Visible only to that user (Account page). Never record secrets, tokens, prompts
 * or file contents here. Capped per user so it cannot grow without bound.
 */
db.run(`CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, user_id INTEGER NOT NULL,
  event TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT ''
)`);
db.run("CREATE INDEX IF NOT EXISTS audit_user ON audit (user_id, id)");

const KEEP = 1000;
let n = 0;

export function audit(userId: number, event: string, detail = "", ip = "") {
  try {
    const clean = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, max);
    db.query("INSERT INTO audit (ts, user_id, event, detail, ip) VALUES (?,?,?,?,?)").run(Date.now(), userId, clean(event, 40), clean(detail, 200), clean(ip, 64));
    if (++n % 50 === 0) db.query("DELETE FROM audit WHERE user_id = ? AND id <= (SELECT MAX(id) FROM audit WHERE user_id = ?) - ?").run(userId, userId, KEEP);
  } catch {} // auditing must never break the request it describes
}

export type AuditRow = { id: number; ts: number; event: string; detail: string; ip: string };
export const recentAudit = (userId: number, limit = 100): AuditRow[] =>
  db.query<AuditRow, [number, number]>("SELECT id, ts, event, detail, ip FROM audit WHERE user_id = ? ORDER BY id DESC LIMIT ?").all(userId, limit);

/** Device methods that change something (reads are not logged). */
export const AUDITED_RPC = new Set([
  "ws.add", "ws.remove", "ws.clone", "git.commit", "git.push", "git.pull", "git.checkout", "git.branch.create", "git.branch.delete", "git.merge", "git.discard",
  "git.stash", "git.undo", "git.revert", "git.cherrypick", "git.op.abort", "git.op.continue", "git.tag.create", "git.tag.delete", "git.resolve", "git.remote.add", "git.remote.set-url", "git.remote.remove", "git.submodule.init", "git.submodule.update", "git.submodule.sync", "git.submodule.add", "git.submodule.remove", "agent.run", "chat.send", "chat.delete", "chat.stop", "continuous.start", "continuous.pause", "continuous.resume", "continuous.stop", "continuous.rework", "continuous.patch.edit", "continuous.approve", "continuous.publish", "continuous.reject", "continuous.delete", "continuous.proposal.delete", "workspace.notes.save", "workspace.notes.delete", "workspace.worktree.delete", "agent.stop", "daemon.update", "daemon.uninstall",
  "tools.save", "tools.delete", "tools.run", "chat.answer", "chat.import", "chat.native.import", "chat.handedover",
]);
