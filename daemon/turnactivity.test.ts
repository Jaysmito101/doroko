// Sorts after agents.test.ts, which must be the first file to import the daemon (see the note in chatthreads.test.ts).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRpc } from "../shared/rpc.ts";
import { parseRelay, relayProblem, type TurnRelay } from "../shared/turn.ts";
import { validIceServers } from "../shared/rtcrpc.ts";
import { turnServers, turnViews } from "./turn.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-activity-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp;
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});
const { configDir } = await import("./paths.ts");
const activity = await import("./activity.ts");
mkdirSync(configDir(), { recursive: true });
beforeEach(() => activity._clear());

const SECRET = "0123456789abcdef0123";
const fixed: TurnRelay = { kind: "static", urls: ["turn:a.example.com:3478?transport=udp"], username: "me", key: "pw-123", at: 1 };
const shared: TurnRelay = { kind: "secret", urls: ["turns:b.example.com:5349?transport=tcp"], key: SECRET, at: 2 };

test("a relay is checked before it is kept, and only its known fields are", () => {
  expect(parseRelay({ ...fixed, extra: 1 })).toEqual(fixed);
  expect(parseRelay({ ...shared, username: "x" })).toEqual(shared);
  expect(relayProblem({ ...fixed, urls: ["http://x"] })).toMatch(/turn:/);
  expect(relayProblem({ ...shared, key: "short" })).toMatch(/16 to 256/);
  expect(relayProblem({ ...fixed, username: "" })).toMatch(/username/);
  expect(validateRpc("turn.set", { add: fixed })).toEqual({ add: fixed });
  expect(validateRpc("turn.set", { add: { ...fixed, urls: [] } })).toBeNull();
  expect(validateRpc("turn.set", { add: fixed, remove: "a".repeat(16) })).toBeNull();
  expect(validateRpc("turn.set", { remove: "../x" })).toBeNull();
});

test("a browser is shown no password or secret, and gets a credential that ends instead of the shared secret", () => {
  const relays = new Map([["b".repeat(16), shared], ["a".repeat(16), fixed]]), now = 1_800_000_000_000;
  expect(JSON.stringify(turnViews(relays))).not.toMatch(/pw-123|0123456789abcdef0123/);
  const ice = turnServers(relays, 3600, now);
  expect(ice[0]).toEqual({ urls: fixed.urls[0]!, username: "me", credential: "pw-123" });
  expect(Number(ice[1]!.username!.split(":")[0])).toBe(now / 1000 + 3600);
  expect(ice[1]!.credential).toBe(createHmac("sha1", SECRET).update(ice[1]!.username!).digest("base64"));
  expect(JSON.stringify(ice)).not.toContain(SECRET);
  expect(validIceServers(ice)).toEqual(ice); // what a connection takes
});

test("the security log keeps what matters, newest first, and repeats itself only after a while", () => {
  activity.deviceIn("k1", "Laptop"); activity.deviceIn("k1", "Laptop"); activity.deviceIn("k2", "Server");
  activity.note("turn_added", "turn:x\n\x07y");
  expect(activity.recent(10).map((r) => [r.event, r.detail])).toEqual([["turn_added", "turn:x y"], ["device_connected", "Server"], ["device_connected", "Laptop"]]);
  expect(activity.recent(1)).toHaveLength(1);
  expect(Object.keys(activity.recent(1)[0]!).sort()).toEqual(["detail", "event", "ts"]);
});

test("refusals cannot push the rest out of the log", () => {
  activity.note("access_revoked", "1 more");
  for (let i = 0; i < 1300; i++) activity.deviceRefused("x", `why ${i}`);
  const rows = activity.recent(200_000);
  expect(rows.some((r) => r.event === "access_revoked")).toBe(true);
  expect(rows.length).toBeLessThanOrEqual(201);
  expect(readFileSync(join(configDir(), "activity.jsonl"), "utf8").split("\n").length).toBeLessThan(300);
});
