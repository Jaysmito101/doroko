import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadTo } from "./update.ts";

const dir = mkdtempSync(join(tmpdir(), "doroko-dl-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("downloadTo", () => {
  test("streams a file and reports progress", async () => {
    const body = "x".repeat(200_000);
    const srv = Bun.serve({ port: 0, fetch: () => new Response(body) });
    const logs: string[] = [];
    try {
      const n = await downloadTo(`http://localhost:${srv.port}/f`, join(dir, "ok.bin"), { size: body.length, log: (m) => logs.push(m) });
      expect(n).toBe(body.length);
      expect(readFileSync(join(dir, "ok.bin"), "utf8")).toBe(body);
    } finally { srv.stop(true); }
  });

  test("a stalled download is aborted quickly and leaves no partial file", async () => {
    // sends some bytes, then goes silent forever
    const srv = Bun.serve({
      port: 0,
      fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("partial")); /* never closes */ } })),
    });
    try {
      const t0 = Date.now();
      await expect(downloadTo(`http://localhost:${srv.port}/f`, join(dir, "stall.bin"), { stallMs: 400 })).rejects.toThrow(/stalled/);
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(existsSync(join(dir, "stall.bin"))).toBe(false);
    } finally { srv.stop(true); }
  });

  test("an HTTP error is reported and nothing is written", async () => {
    const srv = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 404 }) });
    try {
      await expect(downloadTo(`http://localhost:${srv.port}/f`, join(dir, "nf.bin"))).rejects.toThrow(/404/);
      expect(existsSync(join(dir, "nf.bin"))).toBe(false);
    } finally { srv.stop(true); }
  });
});
