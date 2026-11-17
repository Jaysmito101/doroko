import { db } from "./db.ts";

export type LogRow = { seq: number; ts: number; level: "info" | "warn" | "error"; msg: string };
export type LogQuery = {
  level?: "info" | "warn" | "error";
  q?: string;        // case-insensitive substring of the message
  before?: number;   // only entries with seq < before (older page)
  after?: number;    // only entries with seq > after (live tail)
  limit: number;
};
export type LogPage = {
  rows: LogRow[];            // always oldest -> newest
  hasMore: boolean;          // older entries exist beyond this page (not set for `after` queries)
  counts: { info: number; warn: number; error: number }; // over everything stored for the device (ignores filters)
  newest: number;            // highest seq stored, 0 when empty
  total: number;             // entries matching the level/search filters (ignores paging)
  pos: number;               // how many matching entries are at or before the last row of this page (so the page is pos-rows+1 .. pos of total)
};

/** Parses and clamps the query string. Returns an error message for malformed numbers instead of guessing. */
export function parseLogQuery(sp: URLSearchParams): LogQuery | string {
  const num = (name: string): number | undefined | "bad" => {
    const v = sp.get(name);
    if (v === null || v === "") return undefined;
    return /^\d{1,12}$/.test(v) ? Number(v) : "bad";
  };
  const before = num("before"), after = num("after"), limit = num("limit");
  if (before === "bad" || after === "bad" || limit === "bad") return "invalid number";
  const level = sp.get("level");
  if (level && !["info", "warn", "error"].includes(level)) return "invalid level";
  const q = (sp.get("q") ?? "").slice(0, 100);
  return { level: (level || undefined) as LogQuery["level"], q: q || undefined, before, after, limit: Math.min(Math.max(limit ?? 200, 1), 500) };
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

/** Reads one page of a device's synced log. Returns null when the device does not exist or is not owned by `userId`. */
export function queryLogs(deviceId: string, userId: number, o: LogQuery): LogPage | null {
  const owned = db.query<{ id: string }, [string, number]>("SELECT id FROM devices WHERE id = ? AND owner_id = ?").get(deviceId, userId);
  if (!owned) return null;

  const where = ["device_id = ?"]; const args: (string | number)[] = [deviceId];
  if (o.level) { where.push("level = ?"); args.push(o.level); }
  if (o.q) { where.push("msg LIKE ? ESCAPE '\\' COLLATE NOCASE"); args.push(`%${likeEscape(o.q)}%`); }
  if (o.before !== undefined) { where.push("seq < ?"); args.push(o.before); }
  if (o.after !== undefined) { where.push("seq > ?"); args.push(o.after); }

  let rows: LogRow[], hasMore = false;
  if (o.after !== undefined) { // live tail: the next entries after what the client already has
    rows = db.query<LogRow, (string | number)[]>(`SELECT seq, ts, level, msg FROM device_logs WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ?`).all(...args, o.limit);
  } else { // newest page (or an older page when `before` is set); fetch one extra row to learn whether more exist
    const got = db.query<LogRow, (string | number)[]>(`SELECT seq, ts, level, msg FROM device_logs WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`).all(...args, o.limit + 1);
    hasMore = got.length > o.limit;
    rows = got.slice(0, o.limit).reverse();
  }
  const counts = { info: 0, warn: 0, error: 0 };
  for (const r of db.query<{ level: keyof typeof counts; n: number }, [string]>("SELECT level, COUNT(*) AS n FROM device_logs WHERE device_id = ? GROUP BY level").all(deviceId)) counts[r.level] = r.n;
  const newest = db.query<{ s: number | null }, [string]>("SELECT MAX(seq) AS s FROM device_logs WHERE device_id = ?").get(deviceId)?.s ?? 0;
  // position within the filtered log, for "201-400 of 4,980"
  const base = ["device_id = ?"]; const bargs: (string | number)[] = [deviceId];
  if (o.level) { base.push("level = ?"); bargs.push(o.level); }
  if (o.q) { base.push("msg LIKE ? ESCAPE '\\' COLLATE NOCASE"); bargs.push(`%${likeEscape(o.q)}%`); }
  const total = db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM device_logs WHERE ${base.join(" AND ")}`).get(...bargs)?.n ?? 0;
  const lastSeq = rows.at(-1)?.seq;
  const pos = lastSeq === undefined ? 0 : db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM device_logs WHERE ${base.join(" AND ")} AND seq <= ?`).get(...bargs, lastSeq)?.n ?? 0;
  return { rows, hasMore, counts, newest, total, pos };
}

/**
 * What the server tells a (re)connecting device it already has. Entries up to `log_floor` were cleared on purpose, so the device
 * must not send them again; otherwise clearing the log would be undone by the next reconnect.
 */
export function syncedUpTo(deviceId: string): number {
  const last = db.query<{ s: number | null }, [string]>("SELECT MAX(seq) AS s FROM device_logs WHERE device_id = ?").get(deviceId)?.s ?? 0;
  const floor = db.query<{ f: number }, [string]>("SELECT log_floor AS f FROM devices WHERE id = ?").get(deviceId)?.f ?? 0;
  return Math.max(last, floor);
}

/** Deletes a device's stored log: everything, or only entries older than `olderThanDays`. Returns how many entries were removed (null: not yours). */
export function clearLogs(deviceId: string, userId: number, olderThanDays?: number): number | null {
  const owned = db.query<{ id: string }, [string, number]>("SELECT id FROM devices WHERE id = ? AND owner_id = ?").get(deviceId, userId);
  if (!owned) return null;
  return db.transaction(() => {
    if (olderThanDays === undefined) {
      const newest = db.query<{ s: number | null }, [string]>("SELECT MAX(seq) AS s FROM device_logs WHERE device_id = ?").get(deviceId)?.s ?? 0;
      if (newest) db.query("UPDATE devices SET log_floor = MAX(log_floor, ?) WHERE id = ?").run(newest, deviceId); // remember, so a reconnect cannot resurrect it
      return db.query("DELETE FROM device_logs WHERE device_id = ?").run(deviceId).changes;
    }
    const cutoff = Date.now() - olderThanDays * 86_400_000;
    raiseFloor(deviceId, cutoff); // if this removes everything, a reconnect must not make the device re-send it all
    return db.query("DELETE FROM device_logs WHERE device_id = ? AND ts < ?").run(deviceId, cutoff).changes;
  })();
}

/** Retention: keep the newest `keep` entries per device and drop anything older than `days` (0 = no age limit). */
export function pruneLogs(keep: number, days: number): number {
  let n = db.query("DELETE FROM device_logs WHERE seq <= (SELECT MAX(seq) FROM device_logs d2 WHERE d2.device_id = device_logs.device_id) - ?").run(keep).changes;
  if (days > 0) {
    const cutoff = Date.now() - days * 86_400_000;
    db.query("UPDATE devices SET log_floor = MAX(log_floor, COALESCE((SELECT MAX(seq) FROM device_logs l WHERE l.device_id = devices.id AND l.ts < ?), 0))").run(cutoff);
    n += db.query("DELETE FROM device_logs WHERE ts < ?").run(cutoff).changes;
  }
  return n;
}

/** Remember the highest seq among entries older than `cutoff` (about to be deleted) so they are never re-requested. */
function raiseFloor(deviceId: string, cutoff: number) {
  db.query("UPDATE devices SET log_floor = MAX(log_floor, COALESCE((SELECT MAX(seq) FROM device_logs l WHERE l.device_id = devices.id AND l.ts < ?), 0)) WHERE id = ?").run(cutoff, deviceId);
}
