import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountCred } from "../shared/account.ts";

const root = mkdtempSync(join(tmpdir(), "doroko-info-")), before = { L: process.env.LOCALAPPDATA, X: process.env.XDG_CONFIG_HOME, H: process.env.HOME };
const info = await import("./deviceinfo.ts"), { loadIdentity } = await import("./identity.ts");
let run = 0;
beforeEach(() => { process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = process.env.HOME = join(root, String(++run)); info._reset(); });
afterAll(() => {
  for (const [k, v] of [["LOCALAPPDATA", before.L], ["XDG_CONFIG_HOME", before.X], ["HOME", before.H]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  info._reset(); rmSync(root, { recursive: true, force: true });
});
const a = loadIdentity(join(root, "ida")), b = loadIdentity(join(root, "idb"));
const members = [{ dev: "a", pk: a.publicHex }, { dev: "b", pk: b.publicHex }] as unknown as AccountCred[];
const about = { os: "linux", arch: "x64", version: "1.2.3", protocol: 51 }, T = Date.now();

test("a device says what it is once, then again when something changed or some minutes have passed", () => {
  expect(info.publish("a", a, about, T)).toBe(true);
  expect(info.publish("a", a, about, T + 1000)).toBe(false);
  expect(info.publish("a", a, { ...about, version: "1.2.4" }, T + 2000)).toBe(true);
  expect(info.publish("a", a, { ...about, version: "1.2.4" }, T + 2000 + info.BEAT_MS)).toBe(true);
  expect(info.list(members).get("a")).toEqual({ ...about, version: "1.2.4", seen: T + 2000 + info.BEAT_MS });
  info._reset();
  expect(info.list(members).get("a")?.version).toBe("1.2.4"); // kept across restarts
});
test("the others take only what the device itself signed, and only newer", () => {
  info.publish("b", b, about, T);
  const real = info.get("b")!;
  process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = process.env.HOME = join(root, String(++run)); info._reset();
  for (const bad of [null, { ...real, version: "9.9.9" }, { ...real, at: real.at + 1 }, { ...real, os: "<b>" }, { ...real, at: T + 3600_000 }]) info.put("b", bad, members, T);
  info.put("a", real, members, T); // someone else's record under this name
  expect(info.list(members).size).toBe(0);
  info.put("b", real, members, T);
  expect(info.list(members).get("b")).toEqual({ ...about, seen: T });
  info.put("b", { ...real, at: T - 5 }, members, T);
  expect(info.get("b")).toEqual(real);
  expect(info.list(members.slice(0, 1)).size).toBe(0); // it left the account
});
test("a shared name finds a device, but never one that goes by another's own name", () => {
  const l = [{ id: "a", own: "pc", name: "Desk" }, { id: "b", own: "server", name: "PC" }, { id: "c", own: "nas", name: "box" }, { id: "d", own: "pi", name: "Box" }];
  expect(info.byName("desk", l)).toBe("a");
  expect(info.byName("pc", l)).toBeUndefined(); // that is a's own name, whatever b is called
  expect(info.byName("box", l)).toBeUndefined(); // two of them
  expect(l.map((d) => info.callable(d, l))).toEqual(["Desk", "server", "nas", "pi"]);
});
test("a device that leaves says so itself, and counts again once it is back", async () => {
  const { deviceSaysText } = await import("../shared/account.ts"), { verifySignature } = await import("./identity.ts");
  info.publish("b", b, about, T);
  expect(info.publish("b", b, about, T + 10, true)).toBe(true);
  const left = info.list(members).get("b")!;
  expect(verifySignature(b.publicHex, new TextEncoder().encode(deviceSaysText("b", { ...about, at: left.seen, gone: true })), left.gone!)).toBe(true);
  const said = info.get("b")!;
  info.put("b", { ...said, at: said.at + 1, gone: undefined }, members, T + 20); // nobody else can say it is back
  expect(info.list(members).get("b")!.gone).toBeDefined();
  expect(info.publish("b", b, about, T + 30)).toBe(true);
  expect(info.list(members).get("b")!.gone).toBeUndefined();
});
