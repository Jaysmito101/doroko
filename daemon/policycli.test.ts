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
    m.setKey("updates.allowRemote", "off");
    const p = pol();
    expect(p.agents).toEqual({ enabled: true });
    expect(p.updates).toEqual({ allowRemote: false });
    expect(p.custom).toEqual({ keep: true });
    expect(m.describePolicy()).toContain("Remote updates     blocked");
  });
});

describe("more policy types", async () => {
  const m = await import("./policycli.ts");
  const pm = await import("./policy.ts");

  test("deny hides a folder inside home; undeny restores it; the home folder itself cannot be denied", () => {
    const priv = join(tmp, "home", "private"); mkdirSync(priv, { recursive: true });
    expect(pm.inDeny(priv)).toBe(false);
    m.denyPath(priv);
    expect(pol().deniedPaths).toHaveLength(1);
    expect(pm.inDeny(priv)).toBe(true);
    expect(pm.inDeny(join(priv, "deeper"))).toBe(true);
    expect(() => m.denyPath(priv)).toThrow(/already denied/);
    expect(() => m.denyPath(join(tmp, "home"))).toThrow(/whole home/);
    m.undenyPath(priv);
    expect(pm.inDeny(priv)).toBe(false);
    expect(() => m.undenyPath(priv)).toThrow(/not in the denied list/);
  });

  test("readOnly and gitNetwork are off/on by default and toggle", () => {
    rmSync(polFile, { force: true });
    expect(pm.ownerPolicy()).toEqual({ readOnly: false, gitNetwork: true });
    m.setOwner({ readOnly: true, gitNetwork: false });
    expect(pm.ownerPolicy()).toEqual({ readOnly: true, gitNetwork: false });
  });

  test("legacy settings cannot enable automatic or unsigned updates", () => {
    writeFileSync(polFile, JSON.stringify({ updates: { auto: true, requireSignature: false, allowRemote: false } }));
    expect(pm.updatePolicy()).toEqual({ allowRemote: false });
    for (const key of ["updates.auto", "updates.requireSignature"]) {
      expect(() => m.setKey(key, "on")).toThrow(/unknown policy key/);
      expect(() => m.getKey(key)).toThrow(/unknown policy key/);
    }
    expect(m.describePolicy()).toContain("trusted browser approval required");
  });

  test("policy set validates keys and values; folder lists redirect to their commands", () => {
    m.setKey("agents.enabled", "on"); m.setKey("files.write", "on"); m.setKey("readOnly", "off");
    expect(m.getKey("agents.enabled")).toBe(true);
    expect(m.getKey("files.write")).toBe(true);
    expect(pm.filesPolicy().write).toBe(true);
    expect(m.getKey("readOnly")).toBe(false);
    m.setFiles({ write: false });
    expect(pm.filesPolicy().write).toBe(false);
    expect(() => m.setKey("agents.enabled", "maybe")).toThrow(/not on\/off/);
    expect(() => m.setKey("bogus.key", "on")).toThrow(/unknown policy key/);
    expect(() => m.setKey("allowedRoots", "x")).toThrow(/doroko allow/);
    expect(() => m.setKey("deniedPaths", "x")).toThrow(/doroko deny/);
    expect(() => m.getKey("nope")).toThrow(/unknown/);
    expect(Object.keys(m.KEYS)).toContain("gitNetwork");
  });

  test("reset returns everything to the defaults", () => {
    m.resetPolicy();
    expect(pm.ownerPolicy()).toEqual({ readOnly: false, gitNetwork: true });
    expect(pm.agentPolicy().enabled).toBe(false);
    expect(m.listAllowed().extra).toEqual([]);
  });
});

describe("remote shell switch", async () => {
  const m = await import("./policycli.ts"), p = await import("./policy.ts"), t = await import("./terminal.ts");
  test("is on by default, can be turned off and on again from the device, and an off shell cannot be listed or opened", () => {
    rmSync(polFile, { force: true });
    expect(p.terminalPolicy().enabled).toBe(true);
    expect(m.getKey("terminal.enabled")).toBe(true);
    m.setKey("terminal.enabled", "off");
    expect(p.terminalPolicy().enabled).toBe(false);
    expect(m.describePolicy()).toMatch(/Remote shell\s+OFF/);
    expect(() => t.listShells()).toThrow(/turned off/);
    const sent: any[] = [];
    t.handleMessage({ info() {}, warn() {}, error() {} } as any, { t: "terminal", dev: "d", session: "a".repeat(16), action: "open", shell: "x", cols: 80, rows: 24 } as any, (m) => sent.push(m));
    expect(JSON.stringify(sent)).toMatch(/turned off/);
    m.setKey("terminal.enabled", "on");
    expect(p.terminalPolicy().enabled).toBe(true);
    expect(m.describePolicy()).toMatch(/Remote shell\s+ON/);
  });
});
