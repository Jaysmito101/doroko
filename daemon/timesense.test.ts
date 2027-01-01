import { expect, test } from "bun:test";
import { clockNote, gapLine, quietBefore, span } from "./timesense.ts";

const H = 3600_000, NOW = Date.parse("2027-01-01T12:00:00Z");
const turn = (at: number, over: any = {}) => ({ id: "x", prompt: "hey", startedAt: at, endedAt: at + 60_000, state: "done", blocks: [], attachments: [], rev: 0, ...over }) as any;

test("how long something took is said the way people say it", () => {
  expect([20 * 60_000, H, 5 * H, 30 * H, 48 * H, 15 * 24 * H, 90 * 24 * H, 800 * 24 * H].map(span)).toEqual(["20 minutes", "1 hour", "5 hours", "30 hours", "2 days", "2 weeks", "3 months", "2 years"]);
});

test("only a long silence between two messages is marked", () => {
  expect(gapLine(turn(NOW), turn(NOW + 48 * H))).toBe("(2 days later)");
  expect(gapLine(turn(NOW), turn(NOW + 20 * 60_000))).toBe("");
  expect(gapLine(turn(NOW, { endedAt: NOW + 5 * H }), turn(NOW + 5 * H))).toBe(""); // it was working
  expect(gapLine(turn(0, { endedAt: 0 }), turn(NOW))).toBe(""); // an imported one without a time
});

test("the silence before a message counts what was really said, not work still running or who came and went", () => {
  const old = turn(NOW - 48 * H), asked = turn(NOW);
  expect(span(quietBefore([old, turn(NOW - H / 2, { quiet: true, prompt: "" }), turn(NOW - H / 2, { presence: true }), asked, turn(NOW + 1000)], asked))).toBe("2 days");
  expect(quietBefore([old, turn(NOW - H / 2), asked], asked)).toBe(0);
  expect(quietBefore([old, turn(NOW - 3 * H, { endedAt: NOW + H }), asked], asked)).toBe(0); // the person wrote while it worked
  expect(quietBefore([asked], asked)).toBe(0);
});

test("an agent always hears what time it is, and after a long silence keeps its memory and knows how old it is", () => {
  expect(clockNote(NOW)).toMatch(/^\[It is Friday.* 1 January 2027.*\d\d:\d\d \(.+\)\.\]\n\n$/);
  const friend = clockNote(NOW, 48 * H, { known: true });
  expect(friend).toContain("nobody had written here for 2 days"); expect(friend).toContain("You remember all that came before"); expect(friend).toContain("never make them feel guilty");
  expect(clockNote(NOW, 48 * H)).not.toContain("You remember"); // a coding agent only gets the time
  expect(clockNote(NOW, 2 * H, { known: true })).not.toContain("You remember");
  expect(clockNote(NOW, 48 * H, { known: true, elsewhere: 2 * H })).toContain("they wrote in another chat 2 hours before it, so they were not away");
});
