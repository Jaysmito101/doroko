import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-shell-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const { configDir } = await import("./paths.ts");
const { run } = await import("./shellexec.ts");
const { validateRpc } = await import("../shared/rpc.ts");
const { validPeerOp } = await import("../shared/peerops.ts");
const log = { info() {}, warn() {}, error() {} } as any;
const setPolicy = async (p: object) => { mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "policy.json"), JSON.stringify(p)); await Bun.sleep(600); }; // the policy file is cached for 500 ms
afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; } rmSync(tmp, { recursive: true, force: true }); });

test("requests are validated strictly (the receiving device does it, after decrypting)", () => {
  expect(validPeerOp({ op: "shell", command: "echo hi" })).toEqual({ op: "shell", command: "echo hi", timeout: 30 });
  expect(validPeerOp({ op: "shell", command: "ls", timeout: 5, shell: "bash", ws: "w1", dry: true })).toEqual({ op: "shell", command: "ls", timeout: 5, shell: "bash", ws: "w1", dry: true });
  for (const bad of [{}, { op: "shell" }, { op: "shell", command: "" }, { op: "shell", command: "   " }, { op: "shell", command: "x".repeat(1201) }, { op: "shell", command: "a\u0000b" }, { op: "shell", command: "ls", timeout: 0 }, { op: "shell", command: "ls", timeout: 121 },
    { op: "shell", command: "ls", shell: "Bash;rm" }, { op: "shell", command: "ls", ws: "../x" }, { op: "shell", command: "ls", dry: "yes" }, { op: "other", command: "ls" }]) expect(validPeerOp(bad)).toBeNull();
  expect(validPeerOp({ op: "shell", command: "line1\nline2\tx" })).not.toBeNull(); // newlines and tabs are fine in a script
  // stopping a reply and asking a conversation's status: only a conversation id, nothing else
  expect(validPeerOp({ op: "stop", thread: "a".repeat(16), dry: true })).toEqual({ op: "stop", thread: "a".repeat(16), dry: true });
  expect(validPeerOp({ op: "query", q: "status", thread: "b".repeat(16) })).toEqual({ op: "query", q: "status", thread: "b".repeat(16) });
  for (const bad of [{ op: "stop" }, { op: "stop", thread: "../x" }, { op: "query", q: "status", thread: "Z".repeat(16) }]) expect(validPeerOp(bad)).toBeNull();
  // sending a file: a workspace id there and two workspace-relative paths, nothing that leaves a workspace
  expect(validPeerOp({ op: "fetch", ws: "w1", path: "dist/app.exe", fromWs: "proj", fromPath: "build/app.exe", dry: true })).toEqual({ op: "fetch", ws: "w1", path: "dist/app.exe", fromWs: "proj", fromPath: "build/app.exe", dry: true });
  for (const bad of [{ op: "fetch", ws: "w1", path: "../x", fromWs: "p", fromPath: "a" }, { op: "fetch", ws: "w1", path: "a", fromWs: "p", fromPath: "/etc/passwd" }, { op: "fetch", ws: "../w", path: "a", fromWs: "p", fromPath: "a" }, { op: "fetch", ws: "w1", path: "C:/x", fromWs: "p", fromPath: "a" }])
    expect(validPeerOp(bad)).toBeNull();
  expect(validPeerOp({ op: "send", message: "hi", thread: "0123456789abcdef" })).toEqual({ op: "send", message: "hi", thread: "0123456789abcdef" });
  expect(validPeerOp({ op: "send", message: "hi", ws: "w1", agent: "codex", model: "gpt-5", effort: "high" })).toMatchObject({ ws: "w1", agent: "codex" });
  for (const bad of [{ op: "send", message: "hi" }, { op: "send", message: "hi", thread: "zz" }, { op: "send", message: "hi", thread: "0123456789abcdef", ws: "w1" }, { op: "send", message: "hi", ws: "w1", agent: "bash" }, { op: "send", message: "x".repeat(4001), ws: "w1", agent: "codex" }]) expect(validPeerOp(bad)).toBeNull();
  expect(validateRpc("shell.exec", { command: "echo hi" })).toBeNull(); // no longer an rpc at all: the server cannot carry commands
});

test("nothing runs unless this device's owner allowed it, and the remote shell is on and the device is not read-only", async () => {
  await setPolicy({});
  const refusal = await run(log, { command: "echo hello", timeout: 10 }).catch((e) => (e as Error).message);
  expect(refusal).toMatch(/doroko policy set agents.remoteShell on/);
  expect(refusal).toContain(`"${(await import("node:os")).hostname()}"`);            // it names the device that must change it
  expect(refusal).toMatch(/ITSELF[\s\S]*not on the device the agent works on/);       // and says it is not the one the agent is on
  expect(refusal).toMatch(/do not change any setting yourself/);
  await setPolicy({ agents: { remoteMessages: true } });                               // allowing MESSAGES does not allow COMMANDS
  await expect(run(log, { command: "echo hello", timeout: 10 })).rejects.toThrow(/agents.remoteShell on/);
  await setPolicy({ agents: { remoteShell: true }, terminal: { enabled: false } });
  await expect(run(log, { command: "echo hello", timeout: 10 })).rejects.toThrow(/remote shell is turned off/);
  await setPolicy({ agents: { remoteShell: true }, readOnly: true });
  await expect(run(log, { command: "echo hello", timeout: 10 })).rejects.toThrow(/read-only/);
});

test("when allowed: a dry run reports where it would run and runs nothing; a real run returns exit code and output; failures and unknown places are reported", async () => {
  await setPolicy({ agents: { remoteShell: true } });
  const dry: any = await run(log, { command: "echo SHOULD_NOT_RUN", timeout: 10, dry: true });
  expect(dry).toMatchObject({ ok: true, cwd: "the home folder" });
  expect(dry.stdout).toBeUndefined();
  const r: any = await run(log, { command: "echo hello-from-doroko", timeout: 20, from: "laptop" });
  expect(r).toMatchObject({ exitCode: 0, timedOut: false, truncated: false });
  expect(r.stdout).toContain("hello-from-doroko");
  const bad: any = await run(log, { command: process.platform === "win32" ? "exit 3" : "exit 3", timeout: 20 });
  expect(bad.exitCode).toBe(3);
  await expect(run(log, { command: "echo x", timeout: 10, ws: "nope" })).rejects.toThrow(/no workspace "nope"/);
  await expect(run(log, { command: "echo x", timeout: 10, shell: "no-such-shell" })).rejects.toThrow(/no shell "no-such-shell"/);
});

test("it does not hand the daemon's own settings to a command, and a command that outlives its timeout is stopped", async () => {
  await setPolicy({ agents: { remoteShell: true } });
  process.env.DOROKO_SECRET_TEST = "leak";
  const win = process.platform === "win32";
  const env: any = await run(log, { command: win ? "echo [$env:DOROKO_SECRET_TEST]" : 'echo "[$DOROKO_SECRET_TEST]"', timeout: 20 });
  expect(env.stdout).not.toContain("leak");
  delete process.env.DOROKO_SECRET_TEST;
  const t0 = Date.now();
  const slow: any = await run(log, { command: win ? "Start-Sleep -Seconds 30" : "sleep 30", timeout: 2 });
  expect(slow.timedOut).toBe(true);
  expect(slow.exitCode).toBeNull();
  expect(Date.now() - t0).toBeLessThan(15_000);
}, 40_000);

test("a look into another device's chat is a small, bounded request", () => {
  const persona = "0123456789abcdef", look = { op: "desk", q: "look", persona, prompt: "Fix the shader", heard: "Done", title: "Chat", thread: persona, wsName: "app" };
  expect(validPeerOp(look)).toEqual(look as never);
  expect(validPeerOp({ ...look, named: true, random: true, extra: 1 })).toEqual({ ...look, named: true, random: true } as never);
  for (const bad of [{ prompt: "" }, { prompt: "x".repeat(1001) }, { heard: "x".repeat(4001) }, { thread: "x" }, { persona: "../x" }]) expect(validPeerOp({ ...look, ...bad })).toBeNull();
  const posted = { op: "desk", q: "posted", persona, job: persona, text: "Mind the cache" };
  expect(validPeerOp(posted)).toEqual(posted as never);
  for (const bad of [{ text: "" }, { text: "x".repeat(601) }, { job: undefined }]) expect(validPeerOp({ ...posted, ...bad })).toBeNull();
});
