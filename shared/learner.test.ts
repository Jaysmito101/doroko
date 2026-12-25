import { expect, test } from "bun:test";
import type { MentorCheck, MentorHunt, MentorState } from "./agentchat.ts";
import { allHunts, byProject, journalPage, progressOf, progressText, trendOf } from "./learner.ts";

const at = (values: number[]) => values.map((value, i) => ({ at: i + 1, value }));
const check = (topic: string, t: number, rating: number): MentorCheck => ({ topic, at: t, rating, evidence: "e", feedback: "f", result: "retry" });
const hunt = (topic: string, t: number, hints: number, outcome: MentorHunt["outcome"], rating?: number): MentorHunt => ({ topic, work: "", thread: "a", first: t, at: t, steps: 2, hints, outcome, feedback: "", rating });
const state = (o: Partial<MentorState>): MentorState => ({ profile: { goal: "", preferences: "", reflection: "" }, topics: [], checks: [], ...o });

test("a direction needs enough results and a real difference", () => {
  expect(trendOf(at([1, 5])).dir).toBe("unknown");
  expect(trendOf(at([2, 2, 2, 3, 3, 4])).dir).toBe("up");
  expect(trendOf(at([4, 4, 3, 3, 2, 2])).dir).toBe("down");
  expect(trendOf(at([3, 2, 3, 3, 2, 3])).dir).toBe("flat");
  expect(trendOf([...at([2, 2, 2, 3, 3, 4])].reverse()).dir).toBe("up"); // the order they come in does not matter
});

test("a forked conversation's checks and bugs count once, the newer copy of a bug wins", () => {
  const a = state({ checks: [check("Caches", 1, 3)], hunts: [hunt("Black", 5, 1, "open")] });
  const b = state({ checks: [check("caches", 1, 3), check("Locks", 2, 2)], hunts: [{ ...hunt("black", 5, 2, "found", 4), at: 9 }] });
  expect(allHunts([a, b])).toMatchObject([{ outcome: "found", hints: 2 }]);
  expect(progressOf([a, b])).toMatchObject({ solved: 1, found: 1 });
  expect(progressOf([a, b]).results.map((r) => r.value)).toEqual([3, 2, 4]);
});

test("projects are kept apart, and too little to go on says nothing", () => {
  const rec = (id: string, ws: string, updatedAt: number, learning: MentorState) => ({ id, title: id, ws, updatedAt, learning, noted: [] });
  const p = byProject([rec("1", "x", 1, state({ checks: [check("A", 1, 1)] })), rec("2", "y", 5, state({ checks: [check("B", 1, 5)] })), rec("3", "x", 3, state({}))]);
  expect(p.map((x) => [x.ws, x.records.length, x.progress.skill.now])).toEqual([["y", 1, 5], ["x", 2, 1]]);
  expect(progressText([state({})])).toBe("");
  expect(progressText([state({ checks: [1, 2, 2, 3, 4, 4].map((r, i) => check("T" + i, i + 1, r)) })])).toContain("overall improving");
});

test("the journal pages through several conversations, lists a copied note once and filters", () => {
  const note = (t: number, kind: "work" | "behaviour" = "work") => ({ kind, topic: "T" + t, work: "", text: "Text " + t, at: t });
  const r = [{ id: "1", ws: "x", learning: state({ notes: [note(5), note(3), note(1, "behaviour")] }) }, { id: "2", ws: "y", learning: state({ notes: [note(4), note(3)] }) }];
  const at = (o: Parameters<typeof journalPage>[1]) => journalPage(r, o).entries.map((n) => n.at);
  expect(journalPage(r, { limit: 2 })).toMatchObject({ total: 4, entries: [{ at: 5, id: "1" }, { at: 4, id: "2" }] });
  expect(at({ from: 2, limit: 2 })).toEqual([3, 1]);
  expect(at({ ws: ["y"] })).toEqual([4, 3]);
  expect(at({ thread: "1", kind: "behaviour" })).toEqual([1]);
  expect(at({ find: "text 4" })).toEqual([4]);
});
