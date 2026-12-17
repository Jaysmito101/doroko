import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import type { Session } from "./auth.ts";

/**
 * A short memory of each account's chat list, so the Chats page has something to show while a device is offline.
 * Only what the list itself shows is kept: id, agent, workspace id, title, times, size, model, outcome and a short preview of the latest
 * reply. Never messages, files or images. Capped per account (newest kept; the cap is the account's own setting, 0 turns it off) and
 * refreshed whenever a device answers a chat list. Removed with the device or the account.
 */
db.run(`CREATE TABLE IF NOT EXISTS chat_cache (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, thread TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (device_id, thread)
)`);
db.run("CREATE INDEX IF NOT EXISTS chat_cache_user ON chat_cache (user_id, updated_at)");
db.run(`CREATE TABLE IF NOT EXISTS user_prefs (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, chat_cache INTEGER NOT NULL DEFAULT 50)`);

export const CACHE_DEFAULT = 50, CACHE_MAX = 500;
const HEX16 = /^[0-9a-f]{16}$/, ID = /^[A-Za-z0-9_-]{1,64}$/;

export type CachedChat = { id: string; agent: string; ws: string; title: string; createdAt: number; updatedAt: number; turns: number; model?: string; last?: string; preview?: string };

export const keepFor = (userId: number): number => db.query<{ chat_cache: number }, [number]>("SELECT chat_cache FROM user_prefs WHERE user_id = ?").get(userId)?.chat_cache ?? CACHE_DEFAULT;

const str = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, n) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
function clean(t: unknown): CachedChat | null {
  if (!t || typeof t !== "object") return null;
  const o = t as Record<string, unknown>;
  if (typeof o.id !== "string" || !HEX16.test(o.id) || typeof o.ws !== "string" || !ID.test(o.ws) || typeof o.agent !== "string" || !ID.test(o.agent)) return null;
  const model = str(o.model, 100), last = str(o.last, 20), preview = str(o.preview, 160);
  return { id: o.id, agent: o.agent, ws: o.ws, title: str(o.title, 120) || "Untitled", createdAt: num(o.createdAt), updatedAt: num(o.updatedAt), turns: num(o.turns), ...(model ? { model } : {}), ...(last ? { last } : {}), ...(preview ? { preview } : {}) };
}

function trim(userId: number) {
  const keep = keepFor(userId);
  db.query("DELETE FROM chat_cache WHERE user_id = ? AND rowid NOT IN (SELECT rowid FROM chat_cache WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?)").run(userId, userId, keep);
}

/** A device answered a chat list: remember it. `whole` is the device's full list (so what it no longer has is forgotten). */
export function rememberChats(userId: number, deviceId: string, list: unknown, whole: boolean) {
  if (!Array.isArray(list) || keepFor(userId) === 0) return;
  const rows = list.slice(0, 1000).map(clean).filter((x): x is CachedChat => !!x);
  const put = db.query("INSERT INTO chat_cache (device_id, thread, user_id, data, updated_at) VALUES (?,?,?,?,?) ON CONFLICT (device_id, thread) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at");
  db.transaction(() => {
    for (const r of rows) put.run(deviceId, r.id, userId, JSON.stringify(r), r.updatedAt);
    if (whole) {
      const have = new Set(rows.map((r) => r.id));
      for (const { thread } of db.query<{ thread: string }, [string]>("SELECT thread FROM chat_cache WHERE device_id = ?").all(deviceId)) if (!have.has(thread)) db.query("DELETE FROM chat_cache WHERE device_id = ? AND thread = ?").run(deviceId, thread);
    }
    trim(userId);
  })();
}
export const forgetChat = (deviceId: string, thread: string) => { db.query("DELETE FROM chat_cache WHERE device_id = ? AND thread = ?").run(deviceId, thread); };

/** /api/chats/cache: GET what is remembered (with the cap), PATCH {keep} to change the cap, DELETE to forget it all. */
export async function handleChatCache(req: Request, s: Session, path: string): Promise<Response | null> {
  if (path !== "/api/chats/cache") return null;
  if (req.method === "GET") {
    const rows = db.query<{ device_id: string; data: string }, [number]>("SELECT device_id, data FROM chat_cache WHERE user_id = ? ORDER BY updated_at DESC").all(s.userId);
    return json({ keep: keepFor(s.userId), max: CACHE_MAX, items: rows.map((r) => ({ ...JSON.parse(r.data), dev: r.device_id })) });
  }
  if (req.method === "PATCH") {
    const b = await readJson(req);
    if (!Number.isInteger(b?.keep) || b.keep < 0 || b.keep > CACHE_MAX) return err(400, `keep must be a whole number from 0 to ${CACHE_MAX}`);
    db.query("INSERT INTO user_prefs (user_id, chat_cache) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET chat_cache = excluded.chat_cache").run(s.userId, b.keep);
    trim(s.userId);
    return json({ keep: b.keep });
  }
  if (req.method === "DELETE") return json({ removed: db.query("DELETE FROM chat_cache WHERE user_id = ?").run(s.userId).changes });
  return null;
}
