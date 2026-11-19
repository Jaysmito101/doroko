import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAtomic } from "./atomicfile.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-atomic-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("saving waits out another program that has the file open (a scanner, a backup, a reader) instead of failing", async () => {
  const target = join(tmp, "task.json");
  writeFileSync(target, "old");
  // Another process opens the file and keeps it open for a moment; on Windows a rename over it fails with EPERM meanwhile.
  const holder = Bun.spawn([process.execPath, "-e", `const fs=require("node:fs");const fd=fs.openSync(${JSON.stringify(target)},"r");console.log("open");Bun.sleepSync(400);fs.closeSync(fd);`], { stdout: "pipe" });
  const reader = holder.stdout.getReader();
  await reader.read(); // the file is open now
  writeAtomic(target, "new");
  await holder.exited;
  expect(readFileSync(target, "utf8")).toBe("new");
  expect(existsSync(target + ".tmp")).toBe(false);
});
