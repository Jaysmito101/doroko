import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A throwaway config folder and home, set before the modules read them; two copies of one repository, and a remote git serves on this machine.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "doroko-carry-test-")));
const saved = Object.fromEntries(["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"].map((k) => [k, process.env[k]]));
for (const k of Object.keys(saved)) process.env[k] = join(tmp, "home");
mkdirSync(join(tmp, "home"));
const carry = await import("./carry.ts");
const { validateRpc } = await import("../shared/rpc.ts");
const { sharedRemote } = await import("../shared/carry.ts");
const { configDir } = await import("./paths.ts");
const git = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a], { cwd, timeout: 15_000 });
  if (r.exitCode) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const port = 20000 + Math.floor(Math.random() * 20000), url = `git://127.0.0.1:${port}/hub.git`;
const hub = join(tmp, "hub.git"), a = join(tmp, "a"), b = join(tmp, "b");
mkdirSync(a); git(tmp, "init", "-q", "--bare", "-b", "main", "hub.git");
const server = Bun.spawn(["git", "daemon", "--reuseaddr", "--listen=127.0.0.1", `--port=${port}`, "--export-all", "--enable=receive-pack", `--base-path=${tmp}`, tmp], { stdout: "ignore", stderr: "ignore" });
const put = (dir: string, f: string, text: string) => writeFileSync(join(dir, f), text), read = (dir: string, f: string) => readFileSync(join(dir, f), "utf8");
const lines = (n: number, change: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => change[i] ?? `line ${i}`).join("\n") + "\n";
git(a, "init", "-q", "-b", "main"); put(a, "f.txt", lines(40)); put(a, "gone.txt", "g\n"); put(a, ".gitignore", "out/\n"); git(a, "add", "."); git(a, "commit", "-qm", "one");
git(a, "remote", "add", "origin", url); git(a, "config", "sendpack.sideband", "false"); // (pushing to git daemon hangs on Windows with it)
for (let i = 0; ; i++) { try { git(a, "push", "-q", "origin", "main"); break; } catch (e) { if (i > 20) throw e; await Bun.sleep(200); } }
git(tmp, "clone", "-q", url, "b");
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ allowedRoots: [tmp], agents: { enabled: true } }));
const A = { id: "wa", name: "a", path: a }, B = { id: "wb", name: "b", path: b };
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([A, B]));
afterAll(async () => {
  Bun.spawnSync(process.platform === "win32" ? ["taskkill", "/PID", String(server.pid), "/T", "/F"] : ["pkill", "-P", String(server.pid)]); server.kill(); await server.exited;
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});
const reset = () => { for (const d of [a, b]) { git(d, "checkout", "-qf", "main"); git(d, "reset", "-q", "--hard", git(hub, "rev-parse", "main")); git(d, "clean", "-qfdx"); git(d, "stash", "clear"); } };
const status = (d: string) => git(d, "status", "--porcelain", "-uall").split("\n").map((l) => l.trim()).filter(Boolean).sort();
const byPatch = async () => {
  const mine = await carry.look(A), there = await carry.look(B, mine);
  return carry.apply(B, { branch: mine.branch, from: "desk", base: there.base!, patch: carry.unpack((await carry.pack(a, there.base!)).data) });
};
const byBranch = async () => {
  const mine = await carry.look(A), p = await carry.push(a, "origin");
  try { return await carry.apply(B, { branch: mine.branch, from: "desk", remote: "origin", temp: p.branch, commit: p.commit }); } finally { await carry.drop(a, p.branch); }
};

test("the same repository is recognised however it is reached", async () => {
  const same = ["https://github.com/Me/App.git", "https://token@github.com/me/app", "git@github.com:me/app.git", "ssh://git@github.com:22/me/app.git/"].map(carry.remoteId);
  expect(new Set(same)).toEqual(new Set(["github.com/me/app"]));
  expect(["C:\\repos\\app", "/srv/app.git", "file:///srv/app"].map(carry.remoteId)).toEqual([null, null, null]);
  expect(["https://me:token@github.com/me/app.git", "git@github.com:me/app.git", "ssh://git@github.com:22/me/app.git"].map(carry.cloneUrl)).toEqual(Array(3).fill("https://github.com/me/app.git"));
  expect(["C:\\repos\\app", "/srv/app.git", "file:///srv/app", "http://hub/app", "https://hub/a/$(x)", "git@hub:../../etc"].map(carry.cloneUrl)).toEqual(Array(6).fill(undefined));
  const look = await carry.look(A);
  expect(look).toMatchObject({ repo: true, branch: "main", changes: 0 });
  expect(JSON.stringify(look)).not.toContain("hub.git"); // the address itself is not given away
  expect(sharedRemote(look.remotes, (await carry.look(B)).remotes)).toMatchObject({ from: "origin", to: "origin" });
  expect(await carry.find({ keys: look.remotes.map((r) => r.key) })).toEqual(["wa", "wb"]);
  expect(await carry.find({ keys: ["0".repeat(32)] })).toEqual([]);
});

for (const [name, go] of [["a patch", byPatch], ["a temporary branch", byBranch]] as const) {
  test(`${name} brings the whole folder: commits, edits, new and deleted files, never secrets or ignored files`, async () => {
    reset();
    git(a, "switch", "-qc", "feature"); put(a, "c.txt", "committed\n"); git(a, "add", "."); git(a, "commit", "-qm", "two");
    put(a, "f.txt", lines(40, { 3: "edited" })); put(a, "naïve name.bin", "x\0y"); rmSync(join(a, "gone.txt")); put(a, ".env", "KEY=1"); put(a, "secrets.json", "{}"); mkdirSync(join(a, "out")); put(a, "out/x", "x");
    const before = status(a), r = await go();
    expect(r).toMatchObject({ branch: "feature", conflicts: [] }); expect(r.stash).toBeUndefined();
    expect(status(a)).toEqual(before); expect(git(a, "stash", "list")).toBe("");
    expect(read(b, "f.txt")).toBe(lines(40, { 3: "edited" })); expect(read(b, "naïve name.bin")).toBe("x\0y"); expect(read(b, "c.txt")).toBe("committed\n");
    for (const f of ["gone.txt", ".env", "secrets.json", "out"]) expect(existsSync(join(b, f))).toBe(false);
    expect(git(b, "diff", "--cached", "--name-only")).toBe(""); // nothing staged
    if (go === byBranch) expect(git(b, "rev-parse", "HEAD")).toBe(git(a, "rev-parse", "HEAD")); // the commit stayed a commit
    expect(git(hub, "branch", "--list", "doroko/*")).toBe(""); expect(git(b, "branch", "-a", "--list", "*doroko*")).toBe("");
    git(b, "switch", "-qf", "main"); git(b, "branch", "-D", "feature"); git(a, "switch", "-qf", "main"); git(a, "branch", "-D", "feature");
  }, 60_000);

  test(`${name} keeps what the target had: its changes in a stash, overlaps as conflicts, its secrets in place`, async () => {
    reset();
    put(b, "f.txt", lines(40, { 3: "theirs" })); git(b, "commit", "-qam", "own work"); put(b, "mine.txt", "wip\n"); put(b, "secrets.json", "{}");
    put(a, "f.txt", lines(40, { 3: "ours", 30: "far away" }));
    const r = await go();
    expect(r.conflicts).toEqual(["f.txt"]); expect(r.stash).toContain("desk");
    expect(read(b, "f.txt")).toContain("<<<<<<<"); expect(read(b, "f.txt")).toContain("far away");
    expect(existsSync(join(b, "mine.txt"))).toBe(false); expect(existsSync(join(b, "secrets.json"))).toBe(true);
    git(b, "reset", "-q", "--hard"); git(b, "stash", "pop"); expect(read(b, "mine.txt")).toBe("wip\n");
  }, 60_000);

  test(`${name} that does not fit leaves the target exactly as it was`, async () => {
    reset();
    git(a, "switch", "-qc", "feature"); put(a, "c.txt", "c\n"); git(a, "add", "."); git(a, "commit", "-qm", "two"); mkdirSync(join(a, "sub")); put(a, "sub/new.txt", "n\n");
    git(b, "branch", "feature"); put(b, "f.txt", "staged\n"); git(b, "add", "."); put(b, "wip.txt", "w\n"); mkdirSync(join(b, "out")); put(b, "out/keep", "k");
    writeFileSync(join(b, ".git", "info", "exclude"), "sub\n"); put(b, "sub", "an ignored file in the way");
    const before = status(b), tip = git(b, "rev-parse", "feature");
    await expect(go()).rejects.toThrow();
    expect(status(b)).toEqual(before); expect(git(b, "rev-parse", "feature")).toBe(tip); expect(git(b, "branch", "--show-current")).toBe("main"); expect(git(b, "stash", "list")).toBe("");
    expect(read(b, "sub")).toContain("in the way"); expect(git(hub, "branch", "--list", "doroko/*")).toBe("");
    writeFileSync(join(b, ".git", "info", "exclude"), ""); git(b, "branch", "-D", "feature"); git(a, "switch", "-qf", "main"); git(a, "branch", "-D", "feature");
  }, 60_000);
}

test("Windows line endings at one end do not turn every file into a change", async () => {
  reset(); git(a, "config", "core.autocrlf", "true");
  put(a, "f.txt", lines(40, { 3: "edited" }).replace(/\n/g, "\r\n")); put(a, "gone.txt", "g\r\n");
  const r = await byPatch(); git(a, "config", "--unset", "core.autocrlf");
  expect(r.files).toBe(1); expect(read(b, "f.txt")).toBe(lines(40, { 3: "edited" }));
}, 60_000);

test("a patch cannot reach outside the workspace, into .git or a secret file", async () => {
  reset();
  const base = git(b, "rev-parse", "HEAD"), add = (f: string) => Buffer.from(`diff --git a/${f} b/${f}\nnew file mode 100644\n--- /dev/null\n+++ b/${f}\n@@ -0,0 +1 @@\n+x\n`);
  for (const f of ["../evil.txt", ".git/hooks/post-checkout", ".env", "sub/id_rsa"]) await expect(carry.apply(B, { branch: "main", from: "desk", base, patch: add(f) })).rejects.toThrow();
  expect(status(b)).toEqual([]); expect(existsSync(join(tmp, "evil.txt"))).toBe(false);
  expect(() => carry.unpack("AAAA")).toThrow("whole");
  await expect(carry.drop(a, "doroko/handover-0123456789abcdef")).rejects.toThrow("not a temporary branch");
}, 60_000);

test("the requests take only what they should", () => {
  const oid = "a".repeat(40), temp = "doroko/handover-0123456789abcdef";
  expect(validateRpc("git.carry.look", { ws: "w1", branch: "x", commits: [oid] })).toEqual({ ws: "w1", branch: "x", commits: [oid] });
  expect(validateRpc("git.carry.look", { ws: "w1", commits: ["--all"] })).toBeNull();
  expect(validateRpc("git.carry.drop", { ws: "w1", temp: "main" })).toBeNull();
  expect(validateRpc("git.carry.push", { ws: "w1", remote: "--mirror" })).toBeNull();
  expect(validateRpc("git.carry.apply", { ws: "w1", from: "desk", branch: "-f", upload: "1".repeat(16), base: oid })).toBeNull();
  expect(validateRpc("git.carry.apply", { ws: "w1", from: "desk", remote: "origin", temp, commit: oid })).toEqual({ ws: "w1", from: "desk", remote: "origin", temp, commit: oid });
});

test("sharing a saved revision via a temporary branch preserves its commits and excludes later edits", async () => {
  reset();
  put(a, "c.txt", "committed\n");
  git(a, "add", "c.txt");
  git(a, "commit", "-qm", "channel commit");
  put(a, "f.txt", "saved revision\n");
  const { head, tree } = await carry.snapshot(a);
  put(a, "f.txt", "later edit\n");
  const { branch, commit } = await carry.pushSnapshot(a, "origin", head, tree);
  try {
    const result = await carry.apply(B, { remote: "origin", temp: branch, commit, from: "channel revision" });
    expect(result.conflicts).toEqual([]);
    expect(result.commits).toBe(1);
    expect(git(b, "rev-parse", "HEAD")).toBe(head);
    expect(read(b, "f.txt")).toBe("saved revision\n");
    expect(read(a, "f.txt")).toBe("later edit\n");
  } finally { await carry.drop(a, branch); }
}, 60_000);
