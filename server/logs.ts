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
  return { rows, hasMore, counts, newest };
}
