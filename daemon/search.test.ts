import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-search-test-"));
// The temp folder is inside AppData, which is a protected place: point that elsewhere for this file.
const KEYS = ["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const, saved = KEYS.map((k) => process.env[k]);
for (const k of KEYS) process.env[k] = join(tmp, "home", k);
const { forgetFileList, listFiles, parseIgnore } = await import("./filelist.ts");
const { find, grep } = await import("./search.ts");
const put = (root: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }
};
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" });
const repo = join(tmp, "repo"), plain = join(tmp, "plain"), many = join(tmp, "many");
const files = async (root: string) => { forgetFileList(); return (await listFiles(root)).files; };

beforeAll(() => {
  mkdirSync(repo);
  git(repo, "init", "-q");
  put(repo, {
    ".gitignore": "out/\n*.log\n/secret-plans.md\n", "src/app.ts": "needle\n", "src/gone.ts": "needle\n", "out/app.js": "needle\n", "debug.log": "needle\n", "secret-plans.md": "needle\n",
    "node_modules/x/app.js": "needle\n", ".env": "needle\n", "pkg/.gitignore": "tmp\n", "pkg/app.ts": "needle\n", "pkg/tmp/app.ts": "needle\n",
    "out/ws/app.ts": "needle\n",
  });
  git(repo, "add", "src", ".gitignore");
  git(repo, "commit", "-qm", "x");
  rmSync(join(repo, "src/gone.ts"));
  put(repo, { "inner/app.ts": "needle\n", "inner/.gitignore": "skip\n", "inner/skip/app.ts": "needle\n" });
  git(join(repo, "inner"), "init", "-q");
  git(join(repo, "inner"), "add", ".gitignore");
  git(join(repo, "inner"), "commit", "-qm", "x");
  put(plain, {
    ".gitignore": "*.log\ngen/\n!keep.log\n/top.ts\n", "app.ts": "needle\n", "a.log": "needle\n", "keep.log": "needle\n", "gen/app.ts": "needle\n", "top.ts": "needle\n",
    "sub/top.ts": "needle\n", "sub/.gitignore": "local.*\n", "sub/local.ts": "needle\n", "node_modules/app.ts": "needle\n", ".env": "needle\n",
  });
  mkdirSync(many);
  git(many, "init", "-q");
  const lots: Record<string, string> = {};
  for (let i = 0; i < 260; i++) lots[`d${i % 7}/file${i}.txt`] = "one needle\nnothing\ntwo needle needle\nthree NEEDLE";
  put(many, lots);
});
afterAll(() => {
  KEYS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  rmSync(tmp, { recursive: true, force: true });
});

describe("what a search looks at", () => {
  const wanted = [".gitignore", "inner/.gitignore", "inner/app.ts", "pkg/.gitignore", "pkg/app.ts", "src/app.ts"];
  test("a repository: nothing ignored, no secrets, repositories inside included", async () => {
    expect((await files(repo)).filter((f) => f !== "src/gone.ts")).toEqual(wanted);
    expect((await grep(repo, { q: "needle" })).hits.map((h) => h.path)).toEqual(["inner/app.ts", "pkg/app.ts", "src/app.ts"]);
    expect((await find(repo, "app")).results.sort()).toEqual(["inner/app.ts", "pkg/app.ts", "src/app.ts"]);
    expect((await find(repo, "gone")).results).toEqual([]); // deleted, not committed yet
  });
  test("a workspace that is a folder inside a repository", async () => {
    expect(await files(join(repo, "pkg"))).toEqual([".gitignore", "app.ts"]);
  });
  test("a workspace the repository around it ignores is still searched", async () => {
    expect(await files(join(repo, "out", "ws"))).toEqual(["app.ts"]);
  });
  test("a folder without git honours its .gitignore files", async () => {
    expect(await files(plain)).toEqual([".gitignore", "app.ts", "keep.log", "sub/.gitignore", "sub/top.ts"]);
  });
  test("repositories in a folder without git", async () => {
    const got = await files(tmp);
    expect(got).toContain("repo/src/app.ts");
    expect(got).toContain("repo/inner/app.ts");
    expect(got.some((f) => /repo\/(out|node_modules)|debug\.log|\.env|gen\//.test(f))).toBe(false);
  });
  test("a repository cannot make a search run a program", async () => {
    const evil = join(tmp, "evil"), mark = join(tmp, "ran");
    put(evil, { "a.ts": "needle\n" });
    git(evil, "init", "-q");
    git(evil, "config", "core.fsmonitor", `echo x > '${mark.replace(/\\/g, "/")}'; false`);
    expect(await files(evil)).toEqual(["a.ts"]);
    expect(await Bun.file(mark).exists()).toBe(false);
  });
  test("a file created a moment ago is found", async () => {
    await find(plain, "app");
    put(plain, { "sub/brandnew.ts": "x" });
    // The retry window scales with the first listing's cost, including Git startup on Windows.
    const until = Date.now() + 1500;
    let results: string[] = [];
    while (!results.length && Date.now() < until) {
      await Bun.sleep(50);
      results = (await find(plain, "brandnew")).results;
    }
    expect(results).toEqual(["sub/brandnew.ts"]);
    rmSync(join(plain, "sub/brandnew.ts"));
  });
  test("ignore patterns", () => {
    const hit = (pat: string, p: string) => parseIgnore(pat).some((r) => r.re.test(p));
    expect([hit("a/**/b", "a/b"), hit("a/**/b", "a/x/y/b"), hit("**/b", "x/b"), hit("a/**", "a/x/y"), hit("*.[oa]", "x/lib.a"), hit("a?c", "abc"), hit("\\#x", "#x")]).toEqual(Array(7).fill(true));
    expect([hit("/b", "a/b"), hit("a/*", "a/b/c"), hit("*.[!oa]", "lib.a"), hit("a?c", "a/c"), hit("# x", "# x"), hit("a.b", "axb")]).toEqual(Array(6).fill(false));
  });
});

describe("pages", () => {
  test("names: every match once, best first", async () => {
    const got: string[] = [];
    let offset: number | undefined = 0, pages = 0;
    while (offset !== undefined) {
      const r: Awaited<ReturnType<typeof find>> = await find(many, "file", { offset, limit: 100 });
      expect(r.results.length).toBeLessThanOrEqual(100);
      expect(r.total).toBe(260);
      got.push(...r.results); offset = r.next; pages++;
    }
    expect([pages, got.length, new Set(got).size]).toEqual([3, 260, 260]);
    expect((await find(many, "d3", { dirs: true, limit: 1 })).results).toEqual(["d3/"]);
  });
  test("text: every line once, also when a page ends inside a file", async () => {
    for (const limit of [1, 7, 100]) {
      const got: string[] = [];
      let after: { path: string; line: number } | undefined, first = true;
      while (first || after) {
        first = false;
        const r: Awaited<ReturnType<typeof grep>> = await grep(many, { q: "needle", limit, after, ...(limit === 1 ? { include: "d3/*" } : {}) });
        expect(r.hits.length).toBeLessThanOrEqual(limit);
        got.push(...r.hits.map((h) => `${h.path}:${h.line}`)); after = r.next;
      }
      const want = limit === 1 ? 37 * 3 : 780;
      expect([got.length, new Set(got).size]).toEqual([want, want]);
    }
  });
  test("a dashboard that knows no pages still gets one bounded answer", async () => {
    const r = await grep(many, { q: "needle" });
    expect([r.hits.length, r.truncated]).toEqual([500, true]);
  });
});
