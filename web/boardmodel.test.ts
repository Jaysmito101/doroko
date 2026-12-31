import { expect, test } from "bun:test";
import type { Card } from "../shared/channel.ts";
import { YOU } from "../shared/follow.ts";
import { boardColumns, columnShare, isFiltered, NO_FILTER, NO_PRIORITY, NOBODY } from "./boardmodel.ts";

const cards: Card[] = [
  { id: "1", title: "Design tokens baseline", state: "todo", at: 50 },
  { id: "2", title: "Fix login", note: "Safari only", state: "todo", at: 10, priority: "urgent", who: { id: YOU, name: "You" } },
  { id: "12", title: "Design tokens persona.css", state: "todo", at: 30, priority: "low", files: [{ id: "f", kind: "document", name: "rules.pdf", mime: "application/pdf", size: 1 }] },
  { id: "3", title: "Old", state: "done", at: 1, priority: "urgent" }, { id: "4", title: "Recent", state: "done", at: 9, who: { id: "ab", name: "Aqua" } },
];
const ids = (f: Partial<typeof NO_FILTER>, s: "todo" | "done" = "todo") => boardColumns(cards, { ...NO_FILTER, ...f })[s].map((c) => c.id);

test("every word must match, in any field", () => {
  expect(ids({ query: "tokens DESIGN" })).toEqual(["12", "1"]);
  expect(ids({ query: "design safari" })).toEqual([]);
  expect(ids({ query: "safari" })).toEqual(["2"]);
  expect(ids({ query: "rules.pdf" })).toEqual(["12"]);
  expect(ids({ query: "aqua" }, "done")).toEqual(["4"]);
});
test("#1 is one card, not #12", () => { expect(ids({ query: "#1" })).toEqual(["1"]); });
test("filters by assignee and priority, together with the search", () => {
  expect(ids({ who: YOU })).toEqual(["2"]);
  expect(ids({ who: NOBODY })).toEqual(["12", "1"]);
  expect(ids({ priority: "low" })).toEqual(["12"]);
  expect(ids({ priority: NO_PRIORITY })).toEqual(["1"]);
  expect(ids({ who: NOBODY, priority: "low", query: "login" })).toEqual([]);
});
test("sorts: urgent first and closed cards by when they closed, unless asked otherwise", () => {
  expect(ids({})).toEqual(["2", "12", "1"]);
  expect(ids({}, "done")).toEqual(["4", "3"]);
  expect(ids({ sort: "newest" })).toEqual(["12", "2", "1"]);
  expect(ids({ sort: "oldest" })).toEqual(["1", "2", "12"]);
  expect(ids({ sort: "updated" })).toEqual(["1", "12", "2"]);
});
test("sorting alone is not a filter; a crowded column gets more room, up to a limit", () => {
  expect(isFiltered({ ...NO_FILTER, sort: "newest", query: "  " })).toBe(false);
  expect(isFiltered({ ...NO_FILTER, who: NOBODY })).toBe(true);
  expect([0, 5, 9, 34, 100].map(columnShare)).toEqual([1, 1, 2, 3, 3]);
});
