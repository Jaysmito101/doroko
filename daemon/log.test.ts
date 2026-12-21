import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearLogFiles, Logger, logPage } from "./log.ts";

test("device log paging, filtering, tail and clear preserve sequence", () => {
  const dir = mkdtempSync(join(tmpdir(), "doroko-log-"));
  try {
    const log = new Logger(dir);
    log.info("first"); log.error("second"); log.warn("last");
    expect(logPage(dir, { limit: 2 })).toMatchObject({ total: 3, pos: 3, hasMore: true, counts: { error: 1 } });
    expect(logPage(dir, { before: 3, limit: 1, q: "SEC", level: "error" }).rows[0]?.seq).toBe(2);
    expect(logPage(dir, { after: 1, limit: 1 }).pos).toBe(2);
    expect(clearLogFiles(dir, 1).removed).toBe(0);
    expect(clearLogFiles(dir).removed).toBe(2);
    new Logger(dir).info("restart");
    expect(logPage(dir, { limit: 2 }).rows.map(e => e.seq)).toEqual([3, 4]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
