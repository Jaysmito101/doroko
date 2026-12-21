import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An isolated database: server/db.ts reads DOROKO_DATA when it is first imported.
const dir = mkdtempSync(join(tmpdir(), "doroko-logs-"));
process.env.DOROKO_DATA = dir;
const { db } = await import("./db.ts");
const { clearLogs, parseLogQuery, pruneLogs, queryLogs, syncedUpTo } = await import("./logs.ts");

beforeAll(() => {
  db.query("INSERT INTO account_keys (user_id, root_pk, wrapped, created_at) VALUES (1,'a','{}',0),(2,'b','{}',0)").run();
  db.query("INSERT INTO devices (id, owner_id, name, os, arch, secret_hash, created_at) VALUES ('d1',1,'one','linux','x64','h',0),('d2',2,'two','linux','x64','h',0)").run();
  const ins = db.query("INSERT INTO device_logs (device_id, seq, ts, level, msg) VALUES (?,?,?,?,?)");
  for (let i = 1; i <= 30; i++) ins.run("d1", i, 1_000 + i, i % 10 === 0 ? "error" : i % 5 === 0 ? "warn" : "info", i === 7 ? "100% done_ok" : `line ${i}`);
  ins.run("d2", 1, 1, "info", "someone else's");
});
// Test files share one module cache (and so one database handle): close and delete it when the process ends, not when this file does.
process.once("exit", () => { try { db.close(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }); // Windows: the db file must be closed before it can be deleted

const q = (o: Partial<Parameters<typeof queryLogs>[2]> = {}) => queryLogs("d1", "1", { limit: 10, ...o })!;

describe("parseLogQuery", () => {
  test("defaults, clamping and validation", () => {
    expect(parseLogQuery(new URLSearchParams(""))).toEqual({ level: undefined, q: undefined, before: undefined, after: undefined, limit: 200 });
    expect((parseLogQuery(new URLSearchParams("limit=99999")) as any).limit).toBe(500);
    expect((parseLogQuery(new URLSearchParams("limit=0")) as any).limit).toBe(1);
    expect(parseLogQuery(new URLSearchParams("before=abc"))).toBe("invalid number");
    expect(parseLogQuery(new URLSearchParams("after=-1"))).toBe("invalid number");
    expect(parseLogQuery(new URLSearchParams("level=debug"))).toBe("invalid level");
    expect((parseLogQuery(new URLSearchParams("q=" + "x".repeat(300))) as any).q).toHaveLength(100);
  });
});

describe("queryLogs", () => {
  test("newest page, oldest to newest, with hasMore", () => {
    const p = q();
    expect(p.rows.map((r) => r.seq)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    expect(p.hasMore).toBe(true);
    expect(p.newest).toBe(30);
  });
  test("older pages via before, ending with hasMore=false", () => {
    expect(q({ before: 21 }).rows.map((r) => r.seq)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    const last = q({ before: 11 });
    expect(last.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(last.hasMore).toBe(false);
  });
  test("live tail via after returns only newer entries, ascending", () => {
    expect(q({ after: 27 }).rows.map((r) => r.seq)).toEqual([28, 29, 30]);
    expect(q({ after: 30 }).rows).toEqual([]);
    expect(q({ after: 0, limit: 3 }).rows.map((r) => r.seq)).toEqual([1, 2, 3]);
  });
  test("level filter, and counts ignore filters", () => {
    const p = q({ level: "error", limit: 50 });
    expect(p.rows.map((r) => r.seq)).toEqual([10, 20, 30]);
    expect(p.counts).toEqual({ info: 24, warn: 3, error: 3 });
  });
  test("search is case-insensitive and treats % and _ literally", () => {
    expect(q({ q: "LINE 2", limit: 50 }).rows.map((r) => r.seq)).toEqual([2, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    expect(q({ q: "100%", limit: 50 }).rows.map((r) => r.seq)).toEqual([7]);
    expect(q({ q: "done_ok", limit: 50 }).rows.map((r) => r.seq)).toEqual([7]);
    expect(q({ q: "%", limit: 50 }).rows.map((r) => r.seq)).toEqual([7]); // a bare % is not a wildcard
    expect(q({ q: "_", limit: 50 }).rows.map((r) => r.seq)).toEqual([7]);
  });
  test("filters combine with paging", () => {
    expect(q({ level: "info", q: "line 1", before: 15, limit: 3 }).rows.map((r) => r.seq)).toEqual([12, 13, 14]);
  });
  test("a device you do not own does not exist", () => {
    expect(queryLogs("d2", "1", { limit: 10 })).toBeNull();
    expect(queryLogs("nope", "1", { limit: 10 })).toBeNull();
    expect(queryLogs("d2", "2", { limit: 10 })!.rows).toHaveLength(1);
  });
});

describe("position and totals (for page ranges)", () => {
  test("total counts matches ignoring paging; pos is the rank of the page's last row", () => {
    const newest = q({ limit: 10 });
    expect(newest.total).toBe(30);
    expect(newest.pos).toBe(30);                      // the newest page ends at the last entry
    const older = q({ before: 21, limit: 10 });
    expect(older.pos).toBe(20);                       // entries 11..20 of 30
    expect(older.rows.length).toBe(10);
    const errs = q({ level: "error", limit: 2 });
    expect(errs.total).toBe(3); expect(errs.pos).toBe(3);
    expect(q({ level: "error", before: 30, limit: 5 }).pos).toBe(2);
    expect(q({ q: "line 2", limit: 3 }).total).toBe(11);
  });
  test("an empty result has pos 0", () => { expect(q({ q: "no such text" })).toMatchObject({ total: 0, pos: 0, rows: [] }); });
});

describe("clearing, the watermark and retention", () => {
  const ins = () => db.query("INSERT INTO device_logs (device_id, seq, ts, level, msg) VALUES (?,?,?,?,?)");
  const DAY = 86_400_000;
  beforeAll(() => {
    db.query("INSERT INTO devices (id, owner_id, name, os, arch, secret_hash, created_at) VALUES ('d3',1,'three','linux','x64','h',0),('d4',1,'four','linux','x64','h',0)").run();
    const now = Date.now();
    for (let i = 1; i <= 10; i++) ins().run("d3", i, now - (i <= 6 ? 40 : 1) * DAY, "info", `e${i}`); // 6 old (40 days), 4 recent
    for (let i = 1; i <= 5; i++) ins().run("d4", i, now, "info", `x${i}`);
  });

  test("clearing everything removes the entries but remembers how far the log went", () => {
    expect(syncedUpTo("d3")).toBe(10);
    expect(clearLogs("d3", "1", 30)).toBe(6);            // only the 40-day-old ones
    expect(queryLogs("d3", "1", { limit: 50 })!.rows.map((r) => r.msg)).toEqual(["e7", "e8", "e9", "e10"]);
    expect(syncedUpTo("d3")).toBe(10);
    expect(clearLogs("d3", "1")).toBe(4);                // everything
    expect(queryLogs("d3", "1", { limit: 50 })!.rows).toEqual([]);
    // the important part: after clearing, a reconnecting device is told it is synced up to 10 and does not re-send old entries
    expect(syncedUpTo("d3")).toBe(10);
  });
  test("age-based clearing that removes ALL entries still advances the watermark (no resend loop)", () => {
    // d4's entries are brand new; make them look old, then clear by age
    db.query("UPDATE device_logs SET ts = ? WHERE device_id = 'd4'").run(Date.now() - 60 * DAY);
    expect(clearLogs("d4", "1", 7)).toBe(5);
    expect(queryLogs("d4", "1", { limit: 10 })!.rows).toEqual([]);
    expect(syncedUpTo("d4")).toBe(5);
  });
  test("you cannot clear a device you do not own", () => {
    expect(clearLogs("d2", "1")).toBeNull();
    expect(queryLogs("d2", "2", { limit: 10 })!.rows).toHaveLength(1); // untouched
  });
  test("retention keeps the newest N per device and drops the very old, advancing the watermark", () => {
    const now = Date.now();
    db.query("INSERT INTO devices (id, owner_id, name, os, arch, secret_hash, created_at) VALUES ('d5',1,'five','linux','x64','h',0)").run();
    for (let i = 1; i <= 20; i++) ins().run("d5", i, now - (i <= 5 ? 90 : 0) * DAY, "info", `r${i}`);
    pruneLogs(1000, 30);                               // age: entries 1..5 are 90 days old
    expect(queryLogs("d5", "1", { limit: 50 })!.rows.map((r) => r.seq)[0]).toBe(6);
    expect(syncedUpTo("d5")).toBe(20);
    pruneLogs(8, 0);                                   // size: keep the newest 8 (seq 13..20)
    expect(queryLogs("d5", "1", { limit: 50 })!.rows.map((r) => r.seq)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
    // the limit is per device: a second busy device is trimmed to its own newest 8, independently
    db.query("INSERT INTO devices (id, owner_id, name, os, arch, secret_hash, created_at) VALUES ('d6',1,'six','linux','x64','h',0)").run();
    for (let i = 1; i <= 30; i++) ins().run("d6", i, now, "info", `s${i}`);
    pruneLogs(8, 0);
    expect(queryLogs("d6", "1", { limit: 50 })!.rows.map((r) => r.seq)).toEqual([23, 24, 25, 26, 27, 28, 29, 30]);
    expect(queryLogs("d5", "1", { limit: 50 })!.rows).toHaveLength(8);
  });
});
