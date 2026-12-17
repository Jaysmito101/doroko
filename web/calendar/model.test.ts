import { expect, test } from "bun:test";
import type { CalEvent, Job } from "../../shared/calendar.ts";
import { addDays, dayKey, dayLabel, everyText, history, localInput, monthGrid, startOfDay, upcoming } from "./model.ts";

const ev = (o: Partial<CalEvent>) => ({ id: "e", title: "t", enabled: true, nextAt: 0, ...o }) as CalEvent;
const day = new Date(2026, 2, 9).getTime(), nine = day + 9 * 3600_000;

test("a one-off is on its day; paused, finished and out-of-range events are not shown", () => {
  const r = upcoming([ev({ nextAt: nine }), ev({ nextAt: nine, enabled: false }), ev({ nextAt: null }), ev({ nextAt: addDays(nine, 40) })], day, addDays(day, 30));
  expect([...r.keys()]).toEqual(["2026-03-09"]); expect(r.get("2026-03-09")).toHaveLength(1);
});

test("a frequent repeat is one row a day with its count, and every run is counted once", () => {
  const r = upcoming([ev({ nextAt: nine, every: 60 })], day, addDays(day, 2));
  expect(r.get("2026-03-09")).toMatchObject([{ at: nine, count: 15 }]);
  expect(r.get("2026-03-10")).toMatchObject([{ at: addDays(day, 1), count: 24 }]);
  const d = upcoming([ev({ nextAt: nine, every: 1440 })], addDays(day, 5), addDays(day, 7));
  expect([...d.values()].map((s) => [s.length, s[0]!.count])).toEqual([[1, 1], [1, 1]]);
});

test("the month grid is whole weeks from Monday, with every day of the month once", () => {
  for (const [y, m, n] of [[2026, 1, 28], [2026, 2, 31], [2024, 1, 29], [2026, 11, 31]] as const) {
    const g = monthGrid(y, m);
    expect(g.every((w) => w.length === 7 && new Date(w[0]!).getDay() === 1)).toBe(true);
    expect(new Set(g.flat().map(dayKey)).size).toBe(g.length * 7);
    expect(g.flat().filter((d) => new Date(d).getMonth() === m)).toHaveLength(n);
  }
});

test("history holds what ended, by the day it ran, newest first", () => {
  const j = (id: string, state: string, startedAt: number) => ({ id, state, startedAt, createdAt: 0 }) as Job;
  expect(history([j("a", "done", nine), j("b", "failed", nine + 1), j("c", "running", nine)]).get("2026-03-09")!.map((x) => x.id)).toEqual(["b", "a"]);
});

test("labels", () => {
  expect([dayLabel(nine, nine), dayLabel(addDays(nine, 1), nine), dayLabel(addDays(nine, -1), nine)]).toEqual(["Today", "Tomorrow", "Yesterday"]);
  expect([5, 60, 120, 1440, 10080, 20160].map(everyText)).toEqual(["every 5 min", "every hour", "every 2 hours", "every day", "every week", "every 2 weeks"]);
  expect(localInput(nine)).toBe("2026-03-09T09:00"); expect(Date.parse(localInput(nine))).toBe(nine); expect(startOfDay(nine)).toBe(day);
});
