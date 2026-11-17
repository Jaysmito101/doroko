import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchTree } from "./watch.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-watchtree-"));
afterAll(() => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (f: () => boolean, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (f()) return true; await sleep(40); } return f(); };

function fixture(name: string) {
  const root = join(tmp, name);
  for (const d of ["a/b/c", "node_modules/x/y", ".git/refs/heads", ".git/objects/aa", "dist/out"]) mkdirSync(join(root, d), { recursive: true });
  return root;
}

describe("bounded tree watcher (the Linux path)", () => {
  test("watches ordinary folders and the top of .git, never node_modules or build output", async () => {
    const root = fixture("scope");
    const events: string[] = [];
    const w = watchTree(root, (_t, rel) => events.push(rel));
    try {
      // root, a, a/b, a/b/c + .git, .git/refs, .git/refs/heads (remotes does not exist)
      expect(w.count()).toBe(7);
      writeFileSync(join(root, "a", "b", "c", "f.txt"), "x");
      expect(await waitFor(() => events.some((e) => e === "a/b/c/f.txt"))).toBe(true);
      writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
      expect(await waitFor(() => events.some((e) => e === ".git/HEAD"))).toBe(true);
      writeFileSync(join(root, ".git", "refs", "heads", "main"), "abc\n");
      expect(await waitFor(() => events.some((e) => e === ".git/refs/heads/main"))).toBe(true);
      events.length = 0;
      writeFileSync(join(root, "node_modules", "x", "y", "dep.js"), "x");
      writeFileSync(join(root, "dist", "out", "bundle.js"), "x");
      writeFileSync(join(root, ".git", "objects", "aa", "obj"), "x");
      await sleep(400);
      expect(events.filter((e) => e.startsWith("node_modules") || e.startsWith("dist") || e.startsWith(".git/objects"))).toEqual([]);
    } finally { w.close(); }
  });

  test("a folder that appears later is picked up", async () => {
    const root = fixture("newdir");
    const events: string[] = [];
    const w = watchTree(root, (_t, rel) => events.push(rel));
    try {
      mkdirSync(join(root, "fresh"));
      await sleep(300);
      writeFileSync(join(root, "fresh", "inside.txt"), "x");
      expect(await waitFor(() => events.includes("fresh/inside.txt"))).toBe(true);
    } finally { w.close(); }
  });

  test("never watches more folders than the limit, however many exist", () => {
    const root = join(tmp, "many");
    for (let i = 0; i < 60; i++) mkdirSync(join(root, "d" + i), { recursive: true });
    const w = watchTree(root, () => {}, 10);
    try { expect(w.count()).toBeLessThanOrEqual(10); expect(w.count()).toBeGreaterThan(0); } finally { w.close(); }
  });

  test("closing stops everything", async () => {
    const root = fixture("closed");
    const events: string[] = [];
    const w = watchTree(root, (_t, rel) => events.push(rel));
    w.close();
    expect(w.count()).toBe(0);
    writeFileSync(join(root, "a", "late.txt"), "x");
    await sleep(300);
    expect(events).toEqual([]);
  });
});
