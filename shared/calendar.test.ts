import { expect, test } from "bun:test";
import { nextAfter, validateEventInput } from "./calendar.ts";

const event = (o: Record<string, unknown> = {}) => ({ title: "Nightly", prompt: "check deps", at: Date.now() + 3600_000, target: { dev: "cal-d1", ws: "w1", agent: "codex" }, ...o });
test("repeat times, and what is refused", () => {
  expect(nextAfter(1000, undefined, 2000)).toBeNull();
  expect(nextAfter(0, 5, 300_000)).toBe(600_000);
  expect(validateEventInput(event())).not.toBeNull();
  expect(validateEventInput(event({ every: 2 }))).toBeNull();
  expect(validateEventInput(event({ target: { dev: "d", ws: "w", agent: "bash" } }))).toBeNull();
});
