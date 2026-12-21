import type { DeviceNotice, InboxItem } from "../shared/bridge.ts";
import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import type { Session } from "./auth.ts";
import { broadcastInboxRead } from "./live.ts";

/**
 * The inbox: notices devices send for their owner (an agent asked a question, sent a notification, a schedule could not run).
 * Only the owner sees them. They hold short text an agent wrote, so they are capped per user (newest kept) and expire after 30 days.
 */
db.run(`CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, ws TEXT NOT NULL, thread TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL, level TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0
)`);
db.run("CREATE INDEX IF NOT EXISTS inbox_user ON inbox (user_id, id)");

const KEEP = 200, MAX_AGE_MS = 30 * 86400_000;
type Row = { id: number; device_id: string; device: string; ws: string; thread: string; kind: string; level: string; title: string; body: string; ts: number; read: number };
const sealedBody = (title: string, body: string) => !title && body.startsWith("s1.");
const toItem = (r: Row): InboxItem => ({ id: r.id, dev: r.device_id, device: r.device, ws: r.ws, thread: r.thread, kind: r.kind as InboxItem["kind"], level: r.level as InboxItem["level"], title: r.title, body: r.body, ts: r.ts, read: !!r.read, ...(sealedBody(r.title, r.body) ? { sealed: true as const } : {}) });

/** Store a device's notice for its owner. Returns the stored item (to push to their open dashboards), or null. */
export function addNotice(deviceId: string, n: DeviceNotice): { userId: number; item: InboxItem } | null {
  const dev = db.query<{ owner_id: number; name: string }, [string]>("SELECT owner_id, name FROM devices WHERE id = ?").get(deviceId);
  if (!dev) return null;
  const now = Date.now();
  const r = db.query("INSERT INTO inbox (user_id, device_id, ws, thread, kind, level, title, body, ts) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(dev.owner_id, deviceId, n.ws, n.thread ?? "", n.kind, n.level, n.title, n.body, now);
  db.query("DELETE FROM inbox WHERE user_id = ? AND (id <= (SELECT MAX(id) FROM inbox WHERE user_id = ?) - ? OR ts < ?)").run(dev.owner_id, dev.owner_id, KEEP, now - MAX_AGE_MS);
  return { userId: dev.owner_id, item: { id: Number(r.lastInsertRowid), dev: deviceId, device: dev.name, ws: n.ws, thread: n.thread ?? "", kind: n.kind, level: n.level, title: n.title, body: n.body, ts: now, read: false, ...(n.sealed ? { sealed: true as const } : {}) } };
}

/** /api/inbox: GET list (+ unread count), POST /api/inbox/read {ids?} (no ids: all), DELETE (clear). */
export async function handleInbox(req: Request, s: Session, path: string): Promise<Response | null> {
  if (path === "/api/inbox" && req.method === "GET") {
    const rows = db.query<Row, [number, number]>(`SELECT i.id, i.device_id, d.name AS device, i.ws, i.thread, i.kind, i.level, i.title, i.body, i.ts, i.read
      FROM inbox i JOIN devices d ON d.id = i.device_id WHERE i.user_id = ? AND i.ts > ? ORDER BY i.id DESC LIMIT 100`).all(s.userId, Date.now() - MAX_AGE_MS);
    const unread = db.query<{ n: number }, [number, number]>("SELECT COUNT(*) AS n FROM inbox WHERE user_id = ? AND read = 0 AND ts > ?").get(s.userId, Date.now() - MAX_AGE_MS)?.n ?? 0;
    return json({ items: rows.map(toItem), unread });
  }
  if (path === "/api/inbox/read" && req.method === "POST") {
    const b = await readJson(req);
    if (b?.ids === undefined) { db.query("UPDATE inbox SET read = 1 WHERE user_id = ?").run(s.userId); broadcastInboxRead(s.userId, "all"); return json({ ok: true }); }
    if (!Array.isArray(b.ids) || b.ids.length > 100 || !b.ids.every((x: unknown) => Number.isSafeInteger(x))) return err(400, "invalid ids");
    const mark = db.query("UPDATE inbox SET read = 1 WHERE user_id = ? AND id = ? AND read = 0");
    const changed: number[] = [];
    db.transaction(() => { for (const id of b.ids as number[]) if (mark.run(s.userId, id).changes) changed.push(id); })();
    if (changed.length) broadcastInboxRead(s.userId, changed);
    return json({ ok: true });
  }
  if (path === "/api/inbox" && req.method === "DELETE") {
    const r = db.query("DELETE FROM inbox WHERE user_id = ?").run(s.userId);
    return json({ removed: r.changes });
  }
  return null;
}
