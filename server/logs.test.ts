import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An isolated database: server/db.ts reads DOROKO_DATA when it is first imported.
const dir = mkdtempSync(join(tmpdir(), "doroko-logs-"));
process.env.DOROKO_DATA = dir;
const { db } = await import("./db.ts");
const { parseLogQuery, queryLogs } = await import("./logs.ts");

beforeAll(() => {
  db.query("INSERT INTO users (id, username, pw_hash, created_at) VALUES (1,'a','x',0),(2,'b','x',0)").run();
  db.query("INSERT INTO devices (id, owner_id, name, os, arch, secret_hash, created_at) VALUES ('d1',1,'one','linux','x64','h',0),('d2',2,'two','linux','x64','h',0)").run();
  const ins = db.query("INSERT INTO device_logs (device_id, seq, ts, level, msg) VALUES (?,?,?,?,?)");
  for (let i = 1; i <= 30; i++) ins.run("d1", i, 1_000 + i, i % 10 === 0 ? "error" : i % 5 === 0 ? "warn" : "info", i === 7 ? "100% done_ok" : `line ${i}`);
  ins.run("d2", 1, 1, "info", "someone else's");
});
afterAll(() => { try { db.close(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }); // Windows: the db file must be closed before it can be deleted

const q = (o: Partial<Parameters<typeof queryLogs>[2]> = {}) => queryLogs("d1", 1, { limit: 10, ...o })!;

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
    expect(queryLogs("d2", 1, { limit: 10 })).toBeNull();
    expect(queryLogs("nope", 1, { limit: 10 })).toBeNull();
    expect(queryLogs("d2", 2, { limit: 10 })!.rows).toHaveLength(1);
  });
});
