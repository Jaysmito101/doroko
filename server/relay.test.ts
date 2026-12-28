import { expect, test } from "bun:test";
import type { RelayIn } from "../shared/relay.ts";
import { parseRelay } from "../shared/relay.ts";
import { makeRelay } from "./relay.ts";

const CH = "c".repeat(22);
function world() {
  let t = 1_000_000;
  const got: Record<string, RelayIn[]> = {}, buffered: Record<string, number> = {}, on = new Set(["1", "2"]), online = new Set(["a1", "a2", "b1"]);
  const owners: Record<string, string> = { a1: "1", a2: "1", b1: "2" };
  const sink = (id: string) => ({ send: (m: RelayIn) => { (got[id] ??= []).push(m); }, buffered: () => buffered[id] ?? 0 });
  const relay = makeRelay({ on: (o) => on.has(o), device: (owner, id) => online.has(id) && owners[id] === owner ? sink(id) : undefined, now: () => t });
  const tab = {}, browser = (to: string | undefined, body: any, ch = CH, who = tab, owner = "1") => relay.fromBrowser(who, sink("tab"), owner, to, ch, body);
  const device = (id: string, to: string | undefined, ch: string, body: any) => relay.fromDevice(owners[id]!, id, to, ch, body);
  return { relay, device, got, on, online, buffered, tab, browser, tick: (ms: number) => { t += ms; } };
}

test("frames pass both ways between a browser and a device, and between two devices, unread and labelled by the server", () => {
  const w = world();
  w.browser("a1", { d: "bAAAA" });
  w.device("a1", undefined, CH, { d: "bBBBB" });
  expect(w.got).toEqual({ a1: [{ t: "relay", ch: CH, from: "", d: "bAAAA" }], tab: [{ t: "relay", ch: CH, d: "bBBBB" }] });
  const two = "d".repeat(22);
  w.device("a1", "a2", two, { d: "bCCCC" });
  w.device("a2", "a1", two, { ack: 5 }); // both ends may name each other: whoever is first makes the channel
  expect(w.got.a2).toEqual([{ t: "relay", ch: two, from: "a1", d: "bCCCC" }]);
  expect(w.got.a1!.at(-1)).toEqual({ t: "relay", ch: two, from: "a2", ack: 5 });
});

test("nothing passes for an account that did not turn it on, across accounts, or into someone else's channel", () => {
  const w = world();
  w.on.delete("1");
  w.browser("a1", { d: "bAAAA" });
  expect(w.got).toEqual({ tab: [{ t: "relay", ch: CH, end: "off" }] });
  w.on.add("1");
  w.browser("b1", { d: "bAAAA" });
  expect(w.got.tab!.at(-1)).toMatchObject({ end: "offline" }); // it exists for its own account only
  w.device("a1", "b1", "x".repeat(22), { d: "bAAAA" });
  expect(w.got.b1).toBeUndefined();
  w.browser("a1", { d: "bAAAA" });
  w.device("a2", undefined, CH, { d: "bEVIL" });
  w.relay.fromBrowser({}, { send() {}, buffered: () => 0 }, "2", "a1", CH, { d: "bEVIL" });
  expect(JSON.stringify(w.got)).not.toContain("EVIL");
  w.online.delete("a2");
  w.device("a1", "a2", "y".repeat(22), { d: "bAAAA" });
  expect(w.got.a1!.at(-1)).toMatchObject({ end: "offline" });
});

test("a channel ends for both when one leaves, when the relay is turned off, when it is silent, and when it is too much", () => {
  const w = world(), open = () => { w.browser("a1", { d: "bAAAA" }); expect(w.relay.size).toBe(1); };
  open(); w.relay.dropBrowser(w.tab); expect(w.got.a1!.at(-1)).toMatchObject({ end: "gone", from: "" });
  open(); w.relay.dropDevice("1", "a1"); expect(w.got.tab!.at(-1)).toMatchObject({ end: "gone" });
  open(); w.relay.dropAccount("1"); expect(w.got.tab!.at(-1)).toMatchObject({ end: "off" });
  open(); w.tick(4 * 60_000); w.relay.sweep(); expect(w.relay.size).toBe(0);
  open(); w.buffered.a1 = 9 * 1024 * 1024; w.browser("a1", { d: "bAAAA" }); expect(w.got.tab!.at(-1)).toMatchObject({ end: "busy" }); w.buffered.a1 = 0;
  let n = 0;
  const d = "b" + "A".repeat(39_000);
  open(); while (w.relay.size && n < 5000) { w.browser("a1", { d }); n++; }
  expect(n).toBeGreaterThan(500); expect(n).toBeLessThan(5000);
  w.tick(10_000); open();
});

test("only well-formed relay messages are taken", () => {
  expect(parseRelay({ t: "relay", ch: CH, to: "a1", d: "bAAAA", extra: 1 }, "to")).toEqual({ t: "relay", ch: CH, to: "a1", d: "bAAAA" });
  for (const bad of [{ ch: "short", d: "bAA" }, { ch: CH, d: "" }, { ch: CH, d: "zAA" }, { ch: CH, d: "b<>" }, { ch: CH, d: "b" + "A".repeat(50_000) }, { ch: CH, ack: -1 }, { ch: CH, end: "whatever" }, { ch: CH, to: "a/b", d: "bAA" }, { ch: CH }])
    expect(parseRelay({ t: "relay", ...bad }, "to")).toBeNull();
});
