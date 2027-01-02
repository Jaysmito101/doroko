import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "dk-assist-")), bin = join(tmp, "bin"), root = join(tmp, "proj");
Object.assign(process.env, { LOCALAPPDATA: tmp, XDG_CONFIG_HOME: tmp, HOME: tmp, USERPROFILE: tmp, PATH: bin + delimiter + process.env.PATH });
mkdirSync(bin); mkdirSync(join(root, "src"), { recursive: true });
const made = Bun.spawnSync([process.execPath, "build", "--compile", resolve(import.meta.dir, "../scripts/fake-agent.ts"), "--outfile", join(bin, "claude" + (process.platform === "win32" ? ".exe" : ""))], { stdout: "ignore", stderr: "pipe" });
if (made.exitCode) throw new Error(made.stderr.toString());
const { configDir } = await import("./paths.ts"), A = await import("./assist.ts"), { handleRpc } = await import("./rpc.ts"), { setAgents } = await import("./policycli.ts"), U = await import("./usagelog.ts");
if (!configDir().startsWith(tmp)) throw new Error("not isolated");
mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "w", name: "proj", path: root }])); setAgents({ enabled: true });
const git = (...a: string[]) => { const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: root }); if (r.exitCode) throw new Error(r.stderr.toString()); };
const put = (f: string, t: string) => writeFileSync(join(root, f), t);
let n = 0; const id = () => (++n).toString(16).padStart(16, "0");
const code = (o: object = {}) => A.complete({ id: id(), root, agent: "claude-code", model: "haiku", path: "src/a.ts", lang: "typescript", before: "const a = ", after: "\n", lines: 12, edits: false, more: [], ...o });
const message = (o: object = {}) => A.commit({ id: id(), root, agent: "claude-code", history: 5, draft: "", rules: "", ...o });
git("init", "-q"); put(".gitignore", "out/\n"); put("src/a.ts", "const a = 1;\n"); git("add", "-A"); git("commit", "-qm", "feat: begin\n\nSigned-off-by: Secret Person <p@example.com>");
afterAll(async () => { A.rest(); for (let i = 0; i < 40; i++) try { rmSync(tmp, { recursive: true, force: true }); return; } catch { await Bun.sleep(100); } });

test("a suggestion, with exactly what was sent", async () => {
  const r = await code({ more: [{ what: "Open file", path: "src/b.ts", text: "B" }, { what: "Open file", path: ".env", text: "KEY=1" }, { what: "Open file", path: "out/x.js", text: "BUILT" }] });
  expect(r).toMatchObject({ text: "2 * (width + height);", agent: "claude-code", model: "haiku", left: [".env: may hold secrets", "out/x.js: ignored by Git"] });
  expect(r.prompt).toContain("const a = <CURSOR>"); expect(r.prompt).toContain("src/b.ts\nB"); expect(r.prompt).not.toMatch(/KEY=1|BUILT/);
  expect(r.pieces.map((p) => p.path)).toEqual(["src/a.ts", "src/b.ts"]);
  expect(U.history(0).days.find((d) => d.who === "editor")).toMatchObject({ agent: "claude-code", replies: 1, cost: .001 });
}, 20_000);
test("nothing is sent of secret or ignored files, other folders, or with agents off", async () => {
  await expect(code({ path: "config/.env.local" })).rejects.toThrow("secrets");
  await expect(code({ path: "out/a.js" })).rejects.toThrow("Git ignores");
  await expect(code({ root: tmp })).rejects.toThrow("not in Doroko");
  await expect(message({ root: tmp })).rejects.toThrow("not in Doroko");
  setAgents({ enabled: false }); await Bun.sleep(600); await expect(code()).rejects.toThrow("agents are off"); setAgents({ enabled: true }); await Bun.sleep(600);
}, 20_000);
test("it can be stopped, and says why it failed", async () => {
  const mine = id(), p = code({ id: mine, before: "// SLOW\n" }); setTimeout(() => A.cancel(mine), 300);
  await expect(p).rejects.toThrow("stopped");
  await expect(code({ before: "// LIMIT\n" })).rejects.toThrow("5-hour limit");
  expect((await code()).text).toBe("2 * (width + height);");
}, 20_000);
test("a commit message: what is staged, or else everything; no secrets, no names, no trailers", async () => {
  await expect(message()).rejects.toThrow("nothing to commit");
  put("src/new.ts", "export const fresh = 1;\n"); put(".env", "TOKEN=abc\n");
  const all = await message({ draft: "begin of it" });
  expect(all.text).toBe("feat: src/new.ts"); expect(all.prompt).toContain("fresh = 1"); expect(all.prompt).toContain("nothing is staged"); expect(all.prompt).toContain("begin of it");
  expect(all.prompt).toContain("feat: begin"); expect(all.prompt).toContain("+const a = 1;"); // the earlier message, and what that commit changed
  expect(all.prompt).not.toMatch(/TOKEN|Secret Person|example\.com/);
  put("src/a.ts", "const a = 2;\n"); git("add", "src/a.ts", "-f", ".env");
  const staged = await message();
  expect(staged.text).toBe("feat: src/a.ts"); expect(staged.prompt).not.toMatch(/fresh|TOKEN/); expect(staged.left).toEqual([".env: may hold secrets"]);
}, 30_000);
test("only an editor may ask, and nothing of it is in the log", async () => {
  const said: string[] = [], log = { info: (x: string) => said.push(x), warn: (x: string) => said.push(x), error: (x: string) => said.push(x) } as never;
  const ask = { id: id(), root, agent: "claude-code", path: "src/a.ts", lang: "typescript", before: "const hush = ", after: "", lines: 12, edits: false, more: [] };
  for (const via of ["rtc", "server", "e2e"] as const) expect((await handleRpc(log, "assist.complete", ask, via)).ok).toBe(false);
  expect(said.join("\n")).not.toContain("hush");
  expect(readFileSync(join(configDir(), "usage-log.jsonl"), "utf8")).not.toMatch(/src|width/);
});
