import { expect, test } from "bun:test";
import { validPeerOp } from "../shared/peerops.ts";
import { validateRpc } from "../shared/rpc.ts";
import { GONE, makePlan, describePlan, nextRead, nextRun } from "./deskplans.ts";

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

test("a watch covers the side threads: from where they are when it begins, and new ones from their start", () => {
  const plan = { ...makePlan(id, "watch", { task: "Watch" }, here, "Home", now), cursor: "r1" };
  const root = (cursor: string, children: [string, string][]) => ({ cursor, text: cursor === "r1" ? "" : "new", children: children.map(([id, last]) => ({ id, last })) });
  expect(nextRead(plan, root("r1", [["a", "a1"], ["b", ""]]))).toBeUndefined();
  expect(plan.children).toEqual({ a: "a1", b: "" });
  expect(nextRead(plan, root("r2", [["a", "a2"], ["b", ""]]))).toEqual({ thread, more: true }); // the chat itself first
  expect(nextRead(plan, root("r1", [["a", "a2"], ["b", ""]]))).toEqual({ thread: "a", more: false });
  expect(nextRead(plan, root("r1", [["a", "a1"], ["b", ""], ["c", "c1"]]))).toEqual({ thread: "c", more: false });
  expect(nextRead(plan, root("r1", [["b", "b1"]]))?.thread).toBe("b");
  expect(plan.children).toEqual({ b: "" }); // a deleted one is dropped
  expect(nextRead(plan, { cursor: "r1", text: "" })).toBeUndefined(); // an older device names none
});

test("only a chat that is gone or closed ends a watch, never a device that is away or restarting", () => {
  for (const m of ["that chat does not exist any more, or was handed over", "this chat keeps agents out: the person can change that in its menu"]) expect(GONE.test(m)).toBe(true);
  for (const m of ["the other device could not be reached", "not connected", "channel is closed"]) expect(GONE.test(m)).toBe(false);
});

test("a repeating task runs an interval at a time, skips what it missed and ends when told", () => {
  const p = makePlan(id, "later", { task: "Stretch", every: 60 }, undefined, "Home", now), h = 3600_000;
  expect(p).toMatchObject({ at: now + h, every: 60 }); expect(describePlan(p)).toMatchObject({ everyMinutes: 60 });
  expect(nextRun(p, now + h + 5)).toBe(now + 2 * h);
  expect(nextRun(p, now + 5.5 * h)).toBe(now + 6 * h); // was off for hours: once, not five times
  expect(nextRun({ ...p, until: now + 1.5 * h }, now + h)).toBeUndefined();
  expect(nextRun({ ...p, every: undefined }, now + h)).toBeUndefined();
  expect(() => makePlan(id, "later", { task: "x", afterSec: 60, until: "2027-01-01T00:00:00Z" }, undefined, "Home", now)).toThrow(/every/);
});

test("a transcript op says who reads it, and only in a form that can be shown", () => {
  const op = { op: "query", q: "transcript", thread, max: 4000 } as const;
  expect(validPeerOp({ ...op, reader: { id, name: "Ada\n", more: 1 } })).toEqual({ ...op, reader: { id, name: "Ada" } });
  expect(validPeerOp({ ...op, reader: { id: `agent:${thread}`, name: "Claude Code", agent: "claude-code" } })).toEqual({ ...op, reader: { id: `agent:${thread}`, name: "Claude Code", agent: "claude-code" } });
  for (const reader of [{ id: "agent", name: "x" }, { id, name: " " }, "Ada", { id: "<b>", name: "x" }]) expect(validPeerOp({ ...op, reader })).toEqual(op);
});
