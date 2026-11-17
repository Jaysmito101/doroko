import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolated config dir: paths.ts reads these env vars on every call, so the real policy.json is never touched.
const saved = { l: process.env.LOCALAPPDATA, x: process.env.XDG_CONFIG_HOME, h: process.env.HOME, u: process.env.USERPROFILE };
const tmp = mkdtempSync(join(tmpdir(), "doroko-pol-"));
const cfg = process.platform === "win32" ? join(tmp, "AppData", "Local", "Doroko") : join(tmp, ".config", "doroko");
const polFile = join(cfg, "policy.json");
const outside = join(tmp, "elsewhere", "code"); // not inside the (temp) home

beforeAll(() => {
  process.env.HOME = join(tmp, "home"); process.env.USERPROFILE = join(tmp, "home");
  process.env.LOCALAPPDATA = join(tmp, "AppData", "Local"); process.env.XDG_CONFIG_HOME = join(tmp, ".config");
  mkdirSync(join(tmp, "home"), { recursive: true }); mkdirSync(outside, { recursive: true }); mkdirSync(cfg, { recursive: true });
});
afterAll(() => {
  for (const [k, v] of [["LOCALAPPDATA", saved.l], ["XDG_CONFIG_HOME", saved.x], ["HOME", saved.h], ["USERPROFILE", saved.u]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(tmp, { recursive: true, force: true });
});
const pol = () => JSON.parse(readFileSync(polFile, "utf8"));

describe("policy CLI helpers", async () => {
  const m = await import("./policycli.ts");

  test("allow adds a real folder outside home, once", () => {
    const r = m.allowPath(outside);
    expect(pol().allowedRoots).toHaveLength(1);
    expect(r.path.toLowerCase()).toBe(pol().allowedRoots[0].toLowerCase());
    expect(() => m.allowPath(outside)).toThrow(/already allowed/);
    expect(m.listAllowed().extra).toHaveLength(1);
  });
  test("a folder inside an allowed one is reported as already covered", () => {
    const sub = join(outside, "sub"); mkdirSync(sub);
    expect(() => m.allowPath(sub)).toThrow(/inside/);
  });
  test("missing paths, files and protected folders are refused", () => {
    expect(() => m.allowPath(join(tmp, "nope"))).toThrow(/does not exist/);
    writeFileSync(join(tmp, "f.txt"), "x");
    expect(() => m.allowPath(join(tmp, "f.txt"))).toThrow(/not a folder/);
    const ssh = join(tmp, "home", ".ssh"); mkdirSync(ssh, { recursive: true });
    expect(() => m.allowPath(ssh)).toThrow(/protected/);
  });
  test("disallow removes it; the home folder cannot be removed; unknown paths are reported", () => {
    m.disallowPath(outside);
    expect(pol().allowedRoots).toEqual([]);
    expect(() => m.disallowPath(outside)).toThrow(/not in the extra allowed list/);
    expect(() => m.disallowPath(join(tmp, "home"))).toThrow(/always allowed/);
  });
  test("agents/updates settings merge into the file without losing other keys", () => {
    writeFileSync(polFile, JSON.stringify({ allowedRoots: [], custom: { keep: true } }));
    m.setAgents({ enabled: true });
    m.setAgents({ trustRepoConfig: false });
    m.setUpdates({ allowRemote: false });
    const p = pol();
    expect(p.agents).toEqual({ enabled: true, trustRepoConfig: false });
    expect(p.updates).toEqual({ allowRemote: false });
    expect(p.custom).toEqual({ keep: true });
    expect(m.describePolicy()).toContain("Remote updates     blocked");
  });
});
