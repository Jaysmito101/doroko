import { expect, test } from "bun:test";
import { Mesh, neighbors } from "./mesh.ts";

test("the ring stays connected, symmetric and bounded across size changes", () => {
  for (const n of [1, 2, 3, 4, 5, 6, 15, 16, 50]) {
    const ids = Array.from({ length: n }, (_, i) => String(i)).sort();
    for (const [i, id] of ids.entries()) {
      const peers = neighbors(id, [...ids].reverse());
      expect(peers).toHaveLength(Math.min(n - 1, n <= 15 ? 4 : 2));
      if (n > 1) expect(peers).toContain(ids[(i + 1) % n]!);
      for (const peer of peers) expect(neighbors(peer, ids)).toContain(id);
    }
  }
});

test("discovery outage preserves targets, revoked peers are excluded and dropped links redial", async () => {
  let online = true, connected = false, calls = 0, targets: string[] = [];
  const key = "a".repeat(64);
  const mesh = new Mesh("a", async () => {
    if (!online) throw Error("offline");
    return [{ id: "b", idpk: key }, { id: "c", idpk: "b".repeat(64) }];
  }, {
    maintain(ids) { targets = ids; },
    connected: () => connected,
    async connect() { calls++; connected = true; },
  });
  await mesh.refresh([key]);
  online = false;
  await mesh.refresh([]);
  expect(targets).toEqual(["c"]);
  online = true;
  await mesh.refresh([key]);
  expect(calls).toBe(1);
  connected = false;
  await mesh.refresh([key]);
  expect(calls).toBe(2);
});

test("a device reached the long way is tried straight again after a minute, then less often", async () => {
  let now = 0; const straight: number[] = [];
  const mesh = new Mesh("a", async () => [{ id: "b", idpk: "b".repeat(64) }], {
    maintain() {}, connected: () => true, roundabout: () => true, async connect(_who, s) { if (s) straight.push(now / 60_000); },
  }, () => {}, () => now);
  for (; now <= 40 * 60_000; now += 20_000) { await mesh.refresh([]); await Promise.resolve(); }
  expect(straight).toEqual([1, 3, 7, 15, 25, 35]);
});
