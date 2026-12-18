import { afterAll, expect, test } from "bun:test";
import { hostname } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-ph-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const { configDir } = await import("./paths.ts");
const { makeHandlers } = await import("./peerhandlers.ts");
const log = { info() {}, warn() {}, error() {} } as any;
const h = makeHandlers(() => log);
const peer = { id: "devA", name: "laptop" };
const setPolicy = async (p: object) => { mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "policy.json"), JSON.stringify(p)); await Bun.sleep(600); }; // the policy file is cached for 500 ms
afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; } rmSync(tmp, { recursive: true, force: true }); });

test("commands and messages are separate permissions, both off by default, and neither implies the other (a dry run is gated too)", async () => {
  const shellOp = { op: "shell" as const, command: "echo hi", timeout: 5, dry: true };
  const sendOp = { op: "send" as const, message: "hi", ws: "w1", agent: "codex", dry: true };
  await setPolicy({ agents: { enabled: true } });
  await expect(h.shell(peer, shellOp)).rejects.toThrow(/agents.remoteShell on/);
  await expect(h.send(peer, sendOp)).rejects.toThrow(/agents.remoteMessages on/);
  await setPolicy({ agents: { enabled: true, remoteMessages: true } });                 // messages allowed: commands still refused
  await expect(h.shell(peer, shellOp)).rejects.toThrow(/agents.remoteShell on/);
  await expect(h.send(peer, sendOp)).rejects.toThrow(/no workspace "w1"/);               // it got past the permission (this test device has no such workspace)
  await setPolicy({ agents: { enabled: true, remoteShell: true } });                    // commands allowed: messages still refused
  expect(await h.shell(peer, shellOp)).toMatchObject({ ok: true });
  await expect(h.send(peer, sendOp)).rejects.toThrow(/agents.remoteMessages on/);
  await setPolicy({ agents: { enabled: true, remote: true } });                         // the old single switch means nothing any more
  await expect(h.shell(peer, shellOp)).rejects.toThrow(/agents.remoteShell on/);
  await expect(h.send(peer, sendOp)).rejects.toThrow(/agents.remoteMessages on/);
});

test("the refusal names THIS device and says the person must change it there, not where the agent works", async () => {
  await setPolicy({ agents: { enabled: true } });
  for (const [call, key] of [[() => h.shell(peer, { op: "shell", command: "ls", timeout: 5 }), "agents.remoteShell"], [() => h.send(peer, { op: "send", message: "hi", ws: "w1", agent: "codex" }), "agents.remoteMessages"]] as const) {
    const m = await call().catch((e) => (e as Error).message);
    expect(m).toContain(`"${hostname()}"`);
    expect(m).toContain(`doroko policy set ${key} on`);
    expect(m).toMatch(/ITSELF[\s\S]*not on the device the agent works on/);
    expect(m).toMatch(/Tell the person; do not change any setting yourself/);
  }
});

test("messages also need agent sessions on and the device not read-only, with their own explanations", async () => {
  await setPolicy({ agents: { enabled: false, remoteMessages: true } });
  await expect(h.send(peer, { op: "send", message: "hi", ws: "w1", agent: "codex" })).rejects.toThrow(/agent sessions are turned off/);
  await setPolicy({ agents: { enabled: true, remoteMessages: true }, readOnly: true });
  await expect(h.send(peer, { op: "send", message: "hi", ws: "w1", agent: "codex" })).rejects.toThrow(/read-only/);
});

test("a policy file saved with a byte-order mark (Windows PowerShell does that) still counts, and one that cannot be parsed is named in the refusal instead of silently turning everything off", async () => {
  const shellOp = { op: "shell" as const, command: "echo hi", timeout: 5, dry: true };
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), "policy.json"), "\uFEFF" + JSON.stringify({ agents: { enabled: true, remoteShell: true } }));
  await Bun.sleep(600);
  expect(await h.shell(peer, shellOp)).toMatchObject({ ok: true });
  writeFileSync(join(configDir(), "policy.json"), "{ agents: not json");
  await Bun.sleep(600);
  const m = await h.shell(peer, shellOp).catch((e) => (e as Error).message);
  expect(m).toContain("agents.remoteShell on");
  expect(m).toContain(join(configDir(), "policy.json"));            // exactly which file this daemon read
  expect(m).toMatch(/cannot parse it/);
  await setPolicy({ agents: { enabled: true } });
  expect(await h.shell(peer, shellOp).catch((e) => (e as Error).message)).toMatch(/policy.json, where agents.remoteShell is not on/);
});
