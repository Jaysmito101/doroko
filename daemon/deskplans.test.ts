import { expect, test } from "bun:test";
import { validPeerOp } from "../shared/peerops.ts";
import { validateRpc } from "../shared/rpc.ts";
import { makePlan, describePlan } from "./deskplans.ts";

const id = "1122334455667788", thread = "aaaaaaaaaaaaaaaa", here = { thread, device: "Other" };
const now = Date.parse("2026-12-27T00:00:00Z");

test("a watch follows its chat until stopped, or expires and reports to the DM", () => {
  const watch = makePlan(id, "watch", { task: "Flag regressions" }, here, "Home", now);
  expect(watch.reply).toEqual(here);
  expect(watch.until).toBeUndefined();
  const dm = makePlan(id, "watch", { task: "Watch", durationSec: 90, reply: "dm" }, here, "Home", now);
  expect(dm.until).toBe(now + 90_000);
  expect(describePlan(dm).reply).toBe("dm");
  expect(() => makePlan(id, "watch", { task: "Watch" }, undefined, "Home", now)).toThrow();
});

test("delayed and offset-aware tasks survive serialization with the requested destination", () => {
  const later = makePlan(id, "later", { task: "Review", afterSec: 600 }, undefined, "Home", now);
  expect(later.at).toBe(now + 600_000);
  expect(later.reply).toBeUndefined();
  const timed = makePlan(id, "later", { task: "Review", at: "2026-12-27T05:40:00+05:30", reply: thread, replyDevice: "Home" }, here, "Home", now);
  expect(JSON.parse(JSON.stringify(timed))).toMatchObject({ at: later.at, source: here, reply: { thread } });
  for (const bad of [{}, { at: "2026-12-28T05:40:00" }, { at: "2026-12-25T00:00:00Z" }, { afterSec: 1, at: "2027-01-01T00:00:00Z" }])
    expect(() => makePlan(id, "later", { task: "Do something", ...bad }, here, "Home", now)).toThrow();
});

test("remote plans require valid thread and delivery IDs, and cancellation is scoped to a persona", () => {
  const observe = { op: "desk", persona: id, q: "observe", thread, cursor: "abc" } as const;
  expect(validPeerOp(observe)).toEqual(observe);
  expect(validPeerOp({ ...observe, thread: "../" })).toBeNull();
  const delivery = { op: "desk", persona: id, q: "deliver", thread, kind: "watch", id, text: "Update" } as const;
  expect(validPeerOp(delivery)).toEqual(delivery);
  expect(validPeerOp({ ...delivery, kind: "other" })).toBeNull();
  expect(validPeerOp({ ...delivery, id: "" })).toBeNull();
  expect(validateRpc("desk.cancelPlan", { persona: id, id })).toEqual({ persona: id, id });
  expect(validateRpc("desk.cancelPlan", { id })).toBeNull();
});
