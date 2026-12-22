import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A throwaway home, set before the modules read it (the real temp folder sits in AppData, which the daemon never writes to).
const home = mkdtempSync(join(tmpdir(), "doroko-wt-home-"));
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const { diffTrees, headTree, restoreTree, treeNow, changedSinceHead } = await import("./worktree.ts");
const procs = await import("./procs.ts");
const root = join(home, "..", "doroko-wt-ws-" + Date.now());
mkdirSync(root);
afterAll(() => {
  procs.stopEverything();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
});
const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root });
git("init", "-q");
writeFileSync(join(root, ".gitignore"), "ignored/\n"); writeFileSync(join(root, "a.txt"), "one\n"); writeFileSync(join(root, "gone.txt"), "g\n");
git("add", "."); git("commit", "-qm", "init");

test("a checkpoint records tracked and untracked files without touching the repository, and restoring puts the workspace back", async () => {
  writeFileSync(join(root, "a.txt"), "one\nmine\n"); writeFileSync(join(root, "untracked.txt"), "u1\n"); writeFileSync(join(root, ".env"), "SECRET=1\n");
  mkdirSync(join(root, "ignored")); writeFileSync(join(root, "ignored", "x.txt"), "build\n");
  const status = git("status", "--porcelain").stdout.toString();
  const cp = await treeNow(root);
  expect(cp).toMatch(/^[0-9a-f]{40}$/);
  expect(git("status", "--porcelain").stdout.toString()).toBe(status); // nothing changed: no index, stash or ref
  expect(git("stash", "list").stdout.toString()).toBe("");
  expect(await changedSinceHead(root, cp)).toBe(2); // a.txt changed, untracked.txt new; .env and ignored/ are not recorded
  const d = await diffTrees(root, await headTree(root), cp);
  expect(d.files.sort()).toEqual(["a.txt", "untracked.txt"]);
  expect(d.diff).not.toContain("SECRET");

  // the risky step: edits, deletes, creates
  writeFileSync(join(root, "a.txt"), "wrecked\n"); writeFileSync(join(root, "untracked.txt"), "u2\n"); rmSync(join(root, "gone.txt"));
  writeFileSync(join(root, "new.txt"), "n\n"); writeFileSync(join(root, ".env"), "SECRET=2\n"); writeFileSync(join(root, "ignored", "x.txt"), "build2\n");
  const r = await restoreTree(root, cp);
  expect(r.restored.sort()).toEqual(["a.txt", "gone.txt", "untracked.txt"]);
  expect(r.removed).toEqual(["new.txt"]);
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\nmine\n");
  expect(readFileSync(join(root, "untracked.txt"), "utf8")).toBe("u1\n");
  expect(existsSync(join(root, "gone.txt"))).toBe(true);
  expect(existsSync(join(root, "new.txt"))).toBe(false);
  expect(readFileSync(join(root, ".env"), "utf8")).toBe("SECRET=2\n"); // secrets are never touched
  expect(readFileSync(join(root, "ignored", "x.txt"), "utf8")).toBe("build2\n"); // nor ignored files
  expect(git("diff", "--cached", "--name-only").stdout.toString()).toBe("");
  await expect(restoreTree(root, "0".repeat(40))).rejects.toThrow(/no longer/);
});

test("background processes: output is kept, local URLs are found, they can be watched and stopped, and belong to one owner", async () => {
  const shown: any[] = [];
  const cmd = process.platform === "win32" ? "Write-Output 'Local: http://localhost:5173/'; Start-Sleep -Seconds 30" : "echo 'Local: http://localhost:5173/'; sleep 30";
  const p = procs.start({ owner: "chat:a", command: cmd, cwd: root, name: "dev", show: (b) => shown.push({ ...b }) });
  await new Promise<void>((res) => { const stop = procs.watch(p, (_p, line) => { if (line?.text.includes("5173")) { stop(); res(); } }); setTimeout(res, 15000); });
  expect(p.urls).toEqual(["http://localhost:5173/"]);
  expect(shown.at(-1)).toMatchObject({ k: "process", id: p.id, state: "running", urls: ["http://localhost:5173/"] });
  expect(procs.logs(p, { tail: 10 }).output).toContain("Local: http://localhost:5173/");
  expect(() => procs.get("chat:b", p.id)).toThrow(); // another conversation cannot see it
  const ended = new Promise<void>((res) => procs.watch(p, (_p, line) => { if (!line && p.state !== "running") res(); }));
  procs.stop("chat:a", p.id);
  expect(p.state).toBe("stopped");
  await ended;
  expect(shown.at(-1)).toMatchObject({ state: "stopped" });
  const quick = procs.start({ owner: "chat:a", command: process.platform === "win32" ? "exit 3" : "exit 3", cwd: root });
  await quick.proc.exited; await new Promise((r) => setTimeout(r, 200));
  expect(quick.state).toBe("exited"); expect(quick.code).toBe(3);
}, 30000);
