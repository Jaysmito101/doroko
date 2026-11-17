import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// agents.ts reads these env vars when it is first imported, so point them at a temp home BEFORE the dynamic import.
const tmp = mkdtempSync(join(tmpdir(), "doroko-agents-"));
const home = join(tmp, "home");
const saved = { h: process.env.HOME, u: process.env.USERPROFILE, l: process.env.LOCALAPPDATA, a: process.env.APPDATA };
process.env.HOME = home; process.env.USERPROFILE = home;
process.env.LOCALAPPDATA = join(tmp, "local"); process.env.APPDATA = join(tmp, "roaming");
const win = process.platform === "win32";
// where the official installer puts agy: %LOCALAPPDATA%\agy\bin on Windows, ~/.local/bin elsewhere
const binDir = win ? join(tmp, "local", "agy", "bin") : join(home, ".local", "bin");
mkdirSync(binDir, { recursive: true }); mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
const fake = join(binDir, win ? "agy.exe" : "agy");
writeFileSync(fake, win ? "MZ" : "#!/bin/sh\necho 'agy 9.9.9'\n"); try { chmodSync(fake, 0o755); } catch {}

afterAll(() => {
  for (const [k, v] of [["HOME", saved.h], ["USERPROFILE", saved.u], ["LOCALAPPDATA", saved.l], ["APPDATA", saved.a]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(tmp, { recursive: true, force: true });
});

describe("agent detection", async () => {
  const { detectAgents, CONNECTORS } = await import("./agents.ts");

  test("Antigravity CLI is a known connector, detection only (no sessions)", () => {
    const c = CONNECTORS.find((x) => x.id === "antigravity")!;
    expect(c.bins).toEqual(["agy"]);
    expect(c.sessions).toBe(false);
    expect(c.note).toMatch(/read-only/);
  });
  test("a binary in the official install location is found, with its config dir noticed", async () => {
    const a = (await detectAgents()).find((x) => x.id === "antigravity")!;
    expect(a.installed).toBe(true);
    expect(a.path.toLowerCase()).toBe(fake.toLowerCase());
    expect(a.hasConfig).toBe(true);
    expect(a.sessions).toBe(false);
    expect(a.note).toMatch(/Sessions are not available/);
  });
  test("the three session-capable agents keep sessions on", async () => {
    const all = await detectAgents();
    for (const id of ["claude-code", "codex", "opencode"]) expect(all.find((x) => x.id === id)!.sessions).toBe(true);
  });
});
