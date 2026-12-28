import { afterAll, beforeEach, expect, test } from "bun:test";
import type { UpdateApproval } from "../shared/updateapproval.ts";

const kept = new Map<string, string>(), before = globalThis.localStorage;
(globalThis as any).localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } };
afterAll(() => { (globalThis as any).localStorage = before; });
beforeEach(() => kept.clear());
const { approvalHeld, holdApproval, sendApprovals } = await import("./approvals.ts");

const yes = (dev: string, iat = Date.now()) => ({ v: 1, dev, version: "2.0.0", release: "a".repeat(64), iat, client: {} }) as unknown as UpdateApproval;
const device = (id: string, more = {}) => ({ id, online: false, latest: "2.0.0", freshness: "outdated", ...more });
const run = async (list: ReturnType<typeof device>[], fails = false) => {
  const sent: string[] = [];
  sendApprovals(list, async (a: UpdateApproval) => { sent.push(a.dev); if (fails) throw new Error("no"); }); await Bun.sleep(5);
  return sent;
};

test("an approval waits in this browser while the device is off, then goes straight to it, once", async () => {
  holdApproval(yes("d1"));
  expect(await run([device("d1")])).toEqual([]);
  expect(approvalHeld(device("d1"))).toBe(true);
  expect(await run([device("d1", { online: true })])).toEqual(["d1"]);
  expect(approvalHeld(device("d1"))).toBe(false);
});
test("a device that must update before anything else gets it the same way", async () => {
  holdApproval(yes("d2"));
  expect(await run([device("d2", { refused: true })])).toEqual(["d2"]);
});
test("one for another release, an installed one and an expired one are dropped, never sent", async () => {
  holdApproval(yes("d3")); holdApproval(yes("d4")); holdApproval(yes("d5", Date.now() - 8 * 86400_000));
  expect(await run([device("d3", { online: true, latest: "2.0.1" }), device("d4", { online: true, freshness: "current" }), device("d5", { online: true })])).toEqual([]);
  expect(kept.size).toBe(0);
});
test("one that could not be delivered is kept for the next try", async () => {
  holdApproval(yes("d6"));
  expect(await run([device("d6", { online: true })], true)).toEqual(["d6"]);
  expect(approvalHeld(device("d6"))).toBe(true);
});
