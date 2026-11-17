import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// agents.ts reads these env vars when it is first imported, so point them at a temp home BEFORE the dynamic import.
const tmp = mkdtempSync(join(tmpdir(), "doroko-agents-"));
const home = join(tmp, "home");
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
const saved = { h: process.env.HOME, u: process.env.USERPROFILE, l: process.env.LOCALAPPDATA, a: process.env.APPDATA, p: process.env[pathKey] };
process.env.HOME = home; process.env.USERPROFILE = home;
process.env[pathKey] = ""; // hermetic: a real agy/claude/codex installed on the machine running the tests must not be found instead of the fake
process.env.LOCALAPPDATA = join(tmp, "local"); process.env.APPDATA = join(tmp, "roaming");
const win = process.platform === "win32";
// where the official installer puts agy: %LOCALAPPDATA%\agy\bin on Windows, ~/.local/bin elsewhere
const binDir = win ? join(tmp, "local", "agy", "bin") : join(home, ".local", "bin");
mkdirSync(binDir, { recursive: true }); mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
const fake = join(binDir, win ? "agy.exe" : "agy");
writeFileSync(fake, win ? "MZ" : "#!/bin/sh\necho 'agy 9.9.9'\n"); try { chmodSync(fake, 0o755); } catch {}

afterAll(() => {
  for (const [k, v] of [["HOME", saved.h], ["USERPROFILE", saved.u], ["LOCALAPPDATA", saved.l], ["APPDATA", saved.a]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  if (saved.p === undefined) delete process.env[pathKey]; else process.env[pathKey] = saved.p;
  rmSync(tmp, { recursive: true, force: true });
});

describe("agent detection", async () => {
  const { detectAgents, CONNECTORS } = await import("./agents.ts");

  test("Antigravity CLI is a known connector with sessions enabled", () => {
    const c = CONNECTORS.find((x) => x.id === "antigravity")!;
    expect(c.bins).toEqual(["agy"]);
    expect(c.sessions).toBe(true);
  });
  test("a binary in the official install location is found, with its config dir noticed", async () => {
    const a = (await detectAgents()).find((x) => x.id === "antigravity")!;
    expect(a.installed).toBe(true);
    expect(a.path.toLowerCase()).toBe(fake.toLowerCase());
    expect(a.hasConfig).toBe(true);
    expect(a.sessions).toBe(true);
  });
  test("all supported agents have sessions enabled", async () => {
    const all = await detectAgents();
    for (const id of ["claude-code", "codex", "opencode", "antigravity"]) expect(all.find((x) => x.id === id)!.sessions).toBe(true);
  });
});
