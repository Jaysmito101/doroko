import { expect, test } from "bun:test";
import { seriesOf, ticks } from "./usagehistory.tsx";
const u = (day: number, who: string, input: number, model = "m") => ({ day, who, agent: "codex", model, input, output: 0, cached: 0, cost: 0, unpriced: 0, replies: 1 });
const h = (days: any[], names = {}) => ({ days, names, chats: { 7: [], 30: [], 90: [] } }) as any;
test("one agent on two devices is one series, colours go by the whole time and the eighth has none of its own", () => {
  const s = seriesOf([h([u(1, "a", 5), u(1, "chats", 100)], { a: "Aqua" }), h([u(1, "a", 6), u(2, "a", 1)], { a: "Aqua" })], "who");
  expect(s.map((x) => [x.name, x.color])).toEqual([["Your chats", 1], ["Aqua", 2]]); expect(s[1]!.days.get(1)!.input).toBe(11);
  const many = seriesOf([h(Array.from({ length: 9 }, (_, i) => u(1, "a", 9 - i, "m" + i)))], "model"); expect(many.map((x) => x.color)).toEqual([1, 2, 3, 4, 5, 6, 7, 0, 0]);
});
test("the scale has round steps and holds the highest column", () => { expect(ticks(0)).toEqual([0, 1]); expect(ticks(9)).toEqual([0, 5, 10]); for (const m of [.03, 1, 7, 120, 45_000, 3e6]) { const t = ticks(m); expect(t.at(-1)!).toBeGreaterThanOrEqual(m * .999); expect(t.length).toBeLessThan(6); } });
