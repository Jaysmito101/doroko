import { expect, test } from "bun:test";
import { makeFrameRelay } from "./frames.ts";

const env = (n = 100) => ({ sid: "0123456789abcdef", seq: 1, iv: "AAAAAAAAAAAAAAAA", ct: "A".repeat(n) });
function world() {
  let t = 1_000_000;
  const sent: { to: string; msg: any }[] = [];
  const buffered: Record<string, number> = {};
  const owners: Record<string, string> = { a1: "1", a2: "1", b1: "2" };
  const online = new Set(["a1", "a2", "b1"]);
  const relay = makeFrameRelay({
    ownerOf: (id) => owners[id] ?? null,
    target: (id) => (online.has(id) ? { send: (d) => { sent.push({ to: id, msg: JSON.parse(d) }); return d.length; }, getBufferedAmount: () => buffered[id] ?? 0 } : undefined),
    now: () => t,
  });
  return { relay, sent, online, buffered, owners, tick: (ms: number) => { t += ms; } };
}

test("a frame goes to the other device of the same account, labelled with its sender, unread", () => {
  const w = world();
  expect(w.relay.relay("a1", "a2", env())).toBe("sent");
  expect(w.sent).toEqual([{ to: "a2", msg: { t: "pf", from: "a1", env: env() } }]);
});

test("nothing crosses accounts, to itself, to an unknown device, or to a device that is offline", () => {
  const w = world();
  expect(w.relay.relay("a1", "b1", env())).toBe("denied");
  expect(w.relay.relay("b1", "a1", env())).toBe("denied");
  expect(w.relay.relay("a1", "a1", env())).toBe("denied");
  expect(w.relay.relay("a1", "ghost", env())).toBe("denied");
  w.online.delete("a2");
  expect(w.relay.relay("a1", "a2", env())).toBe("offline");
  expect(w.sent).toEqual([]);
});

test("a flood is refused loudly (the caller disconnects the sender), not dropped quietly; the budget refills", () => {
  const w = world();
  let sent = 0, refused = 0;
  for (let i = 0; i < 700; i++) { const r = w.relay.relay("a1", "a2", env(56_000)); if (r === "sent") sent++; else if (r === "too-much") refused++; }
  expect(sent).toBeGreaterThan(400); expect(sent).toBeLessThan(700); expect(refused).toBeGreaterThan(0);
  w.tick(2000);
  expect(w.relay.relay("a1", "a2", env(56_000))).toBe("sent");
  w.buffered.a2 = 20 * 1024 * 1024;                                   // the receiver is not keeping up
  expect(w.relay.relay("a1", "a2", env())).toBe("too-much");
});

test("who owns a device is cached briefly, and forgotten when it goes", () => {
  const w = world();
  w.relay.relay("a1", "a2", env());
  w.owners.a2 = "2";                                                    // moved to another account (should not happen): cache still holds for a moment
  expect(w.relay.relay("a1", "a2", env())).toBe("sent");
  w.relay.forget("a2");
  expect(w.relay.relay("a1", "a2", env())).toBe("denied");
});
