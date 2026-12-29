// Sorts after agents.test.ts, which must be the first file to import the daemon (see the note in chatthreads.test.ts).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText, type Revocations } from "../shared/account.ts";
import { PUBLIC_RELAYS, type MeetSettings } from "../shared/meet.ts";
import { validateRpc } from "../shared/rpc.ts";
import { testRelay } from "../scripts/test-relay.ts";
import { Replica } from "./replica.ts";

const dir = mkdtempSync(join(tmpdir(), "doroko-meeting-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
process.env.LOCALAPPDATA = dir; process.env.XDG_CONFIG_HOME = dir; process.env.HOME = dir;
const meeting = await import("./meeting.ts");
const quiet = { info() {}, warn() {}, error() {} } as any;
afterAll(() => {
  meeting.stop();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; }
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
});

const sk = ed25519.utils.randomSecretKey(), acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
function open(dev: string, seq = () => -1) {
  const body = { v: 1, acct, kind: "device", pk: dev.repeat(64), dev, label: dev, iat: 1 } as const;
  const cred = { ...body, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(credText(body)), sk)).toString("hex") };
  return new Replica(join(dir, dev), () => ({ acct, cred, ...(seq() >= 0 ? { revoked: { seq: seq(), revoked: [] } as unknown as Revocations } : {}) }), () => {});
}

test("relays are off until chosen; the choice and its secret are the same on every device", () => {
  const a = open("a"), b = open("b");
  expect(a.meet()).toBeNull();
  const on = a.meet({ mode: "relays" })!;
  expect(on).toMatchObject({ mode: "relays", relays: PUBLIC_RELAYS, seq: -1 });
  expect(on.secret).toMatch(/^[0-9a-f]{64}$/);
  b.merge(a.snapshot());
  expect(b.meet()).toEqual(on);
  expect(b.meet({ relays: ["wss://relay.example.com"] })).toEqual({ ...on, relays: ["wss://relay.example.com"] }); // the same secret
  a.merge(b.snapshot());
  expect(a.meet({ mode: "off" })).toMatchObject({ mode: "off", relays: ["wss://relay.example.com"] });
});

test("once something is removed there is a new secret, and devices that made one at the same time agree on one", () => {
  let seq = -1;
  const a = open("c", () => seq), b = open("d", () => seq), before = a.meet({ mode: "server" })!;
  b.merge(a.snapshot());
  expect(a.meet("renew")).toEqual(before); // nothing was removed
  seq = 3;
  const one = a.meet("renew")!, two = b.meet("renew")!;
  expect(one).toMatchObject({ mode: "server", seq: 3 });
  expect(new Set([before.secret, one.secret, two.secret]).size).toBe(3);
  a.merge(b.snapshot()); b.merge(a.snapshot());
  expect(a.meet()).toEqual(b.meet());
  expect(a.meet("renew")).toEqual(b.meet()); // done: not again
});

test("the devices take turns making it", () => {
  meeting.follow({ mode: "off", relays: [], secret: "0".repeat(64), seq: 1 }, "me", quiet);
  expect([meeting.due(1, 0, 0), meeting.due(2, 1, 1_000), meeting.due(2, 1, 15_000), meeting.due(2, 1, 16_000), meeting.due(1, 1, 99_000)]).toEqual([false, false, false, true, false]);
});

test("what a browser may ask for is checked", () => {
  expect(validateRpc("meet.set", { mode: "relays", x: 1 })).toEqual({ mode: "relays" });
  expect(validateRpc("meet.set", { relays: ["wss://a.example.com/", "wss://a.example.com"] })).toEqual({ relays: ["wss://a.example.com"] });
  for (const bad of [{}, { mode: "always" }, { relays: ["http://x"] }, { relays: ["ws://a.example.com"] }, { relays: Array(7).fill("wss://a.example.com") }]) expect(validateRpc("meet.set", bad)).toBeNull();
});

test("a setup message goes by the relays or the server in the chosen order, and by the other one when that fails", async () => {
  const relay = testRelay(), other = testRelay(), secret = "ab".repeat(32), set = (mode: MeetSettings["mode"], relays = [relay.url]): MeetSettings => ({ mode, relays, secret, seq: 0 });
  // the other device, on the relay with the same secret
  const { Meeting } = await import("../shared/meeting.ts"), { nostrBoard } = await import("../shared/board.ts"), { codec } = await import("./codec.ts");
  const there = new Meeting({ secret, boards: [nostrBoard(relay.url)], codec, self: "there", answer: async (m, p) => ({ ok: true, result: { m, p, by: "relay" } }) });
  let served = 0;
  const server = async () => { served++; return { by: "server" } as any }, ask = (s = server) => meeting.toDevice<any>("there", "peer.open", { x: 1 }, s, 3000);
  try {
    for (let i = 0; i < 50 && !relay.labels().length; i++) await Bun.sleep(20);
    meeting.follow(set("off"), "me", quiet);
    expect(await ask()).toEqual({ by: "server" });
    expect(relay.connections()).toBe(1); // only the other device: with relays off, this one goes nowhere
    meeting.follow(set("relays"), "me", quiet);
    expect(await ask()).toEqual({ m: "peer.open", p: { x: 1 }, by: "relay" });
    expect([served, meeting.through("there")]).toEqual([1, relay.url.slice(5)]);
    meeting.follow(set("server"), "me", quiet);
    expect(await ask()).toEqual({ by: "server" });
    expect(meeting.through("there")).toBe("Server");
    expect((await ask(async () => { throw new Error("not connected"); })).by).toBe("relay");
    meeting.follow(set("relays", [other.url]), "me", quiet); // the other device is not there
    expect(await ask()).toEqual({ by: "server" });
    meeting.follow(null, "me", quiet);
    for (let i = 0; i < 50 && other.connections(); i++) await Bun.sleep(20);
    expect(other.connections()).toBe(0);
  } finally { there.close(); relay.stop(); other.stop(); }
}, 20_000);
