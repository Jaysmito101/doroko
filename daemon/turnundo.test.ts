import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A throwaway home, set before the modules read it: the real temp folder sits in AppData, which the daemon never writes to.
const home = mkdtempSync(join(tmpdir(), "doroko-undo-home-"));
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const { restore, snapshot, touched } = await import("./turnundo.ts");
const root = join(home, "..", "doroko-undo-ws-" + Date.now());
(await import("node:fs")).mkdirSync(root);
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
});
const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root });
git("init", "-q"); writeFileSync(join(root, "a.txt"), "one\n"); writeFileSync(join(root, "keep.txt"), "k\n"); git("add", "."); git("commit", "-qm", "init");

test("undoing a reply puts back what it changed (including uncommitted work from before it), removes what it created, and touches nothing else", async () => {
  writeFileSync(join(root, "a.txt"), "one\nmine, not committed\n"); // the person's own work before the reply
  writeFileSync(join(root, "notes.txt"), "untracked, mine\n");
  const snap = (await snapshot(root))!;
  expect(snap).toMatch(/^[0-9a-f]{40}$/);
  expect(git("stash", "list").stdout.toString()).toBe(""); // recording changed nothing
  // the reply: edits a.txt, creates b.txt, edits the untracked notes.txt, and something outside the workspace
  writeFileSync(join(root, "a.txt"), "agent rewrote it\n"); writeFileSync(join(root, "b.txt"), "new\n"); writeFileSync(join(root, "notes.txt"), "agent\n"); writeFileSync(join(root, "keep.txt"), "later, by hand\n");
  const tool = (name: string, input: unknown) => ({ k: "tool" as const, id: name + JSON.stringify(input), name, input: JSON.stringify(input), status: "ok" as const, output: "" });
  const turn: any = { blocks: [tool("Edit", { file_path: join(root, "a.txt") }), tool("Write", { file_path: "b.txt" }), tool("Edit", { file_path: join(root, "notes.txt") }), tool("Edit", { file_path: join(tmpdir(), "elsewhere.txt") }), tool("Read", { file_path: join(root, "keep.txt") })] };
  const { files, created } = touched(turn, root);
  expect(files.sort()).toEqual(["a.txt", "b.txt", "notes.txt"]);
  const r = await restore(root, snap, files, created);
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\nmine, not committed\n");
  expect(existsSync(join(root, "b.txt"))).toBe(false);
  expect(r.skipped).toEqual(["notes.txt"]); // untracked before the reply: its earlier content was never recorded, so it is left as it is
  expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("later, by hand\n"); // not part of the reply
  expect(git("diff", "--cached", "--name-only").stdout.toString()).toBe(""); // the index is untouched
});
