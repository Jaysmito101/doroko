import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-lock-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const lock = await import("./agentlock.ts");
const policy = await import("./policy.ts");
const cli = await import("./policycli.ts");
afterEach(() => { for (const o of ["a", "b", "c", "d", "e"]) lock.release(o); });

test("agents share a workspace and run in others beside it", () => {
  lock.claim("a", "chat", "w1");
  lock.claim("e", "single run", "w1"); // a second agent in the same workspace is allowed
  lock.release("e");
  lock.claim("b", "chat", "w2");
  expect(lock.all().length).toBe(2);
  expect(lock.active("w1")).toEqual({ mode: "chat", ws: "w1" });
  expect(lock.active("w3")).toBeNull();
  expect(lock.active()).toEqual({ mode: "chat", ws: "w1" }); // no workspace: the first one, as the dashboard has always read it
  lock.claim("a", "chat", "w1"); // the same run claiming again is not a conflict
});

test("a channel worker excludes other agents until its checkout is released", () => {
  lock.claim("a", "chat", "frontend");
  expect(() => lock.claim("b", "channel work", "frontend", true)).toThrow("workspace is busy");
  lock.release("a");
  lock.claim("b", "channel work", "frontend", true);
  lock.pause("b", true);
  expect(() => lock.claim("a", "chat", "frontend")).toThrow("workspace is busy");
  lock.claim("a", "channel work", "backend", true);
  lock.release("b");
  lock.claim("c", "chat", "frontend");
});

test("releasing frees the workspace; the device limit (default 3) caps how many run at once", () => {
  lock.claim("a", "chat", "w1"); lock.claim("b", "chat", "w2"); lock.claim("c", "chat", "w3");
  expect(() => lock.claim("d", "chat", "w4")).toThrow(/too many agent runs in progress \(this device runs at most 3/);
  lock.release("a");
  lock.claim("d", "chat", "w1");
  expect(lock.all().length).toBe(3);
});

test("the owner sets the limit with `agents.max` (1-8); anything else is refused", async () => {
  expect(policy.agentPolicy().max).toBe(3);
  cli.setKey("agents.max", "1");
  await Bun.sleep(600);
  expect(policy.agentPolicy().max).toBe(1);
  lock.claim("a", "chat", "w1");
  expect(() => lock.claim("b", "chat", "w2")).toThrow(/at most 1 at once/);
  await Bun.sleep(600); // the policy file is cached for 500 ms (a stat per call notices most edits; the TTL bounds the rest)
  cli.setKey("agents.max", "5");
  await Bun.sleep(600);
  expect(cli.getKey("agents.max")).toBe(5);
  for (const bad of ["0", "9", "2.5", "many", ""]) expect(() => cli.setKey("agents.max", bad)).toThrow(/whole number from 1 to 8/);
  expect(cli.KEYS["agents.max"]?.type).toBe("int");
});

test("cleanup", () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; }
  rmSync(tmp, { recursive: true, force: true });
});
