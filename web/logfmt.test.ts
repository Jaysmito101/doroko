import { describe, expect, test } from "bun:test";
import { clock, dayLabel, mergeRows, nearBottom, sameDay, splitMatch, stamp, toText, type LogRow } from "./logfmt.ts";

const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();
const row = (seq: number, level: LogRow["level"] = "info", msg = `m${seq}`, ts = seq): LogRow => ({ seq, ts, level, msg });

describe("time formatting", () => {
  test("clock and stamp are zero-padded local time", () => {
    const t = at(2026, 3, 5, 4, 7, 9);
    expect(clock(t)).toBe("04:07:09");
    expect(stamp(t)).toBe("2026-03-05 04:07:09");
  });
  test("dayLabel: today, yesterday, this year, other year", () => {
    const now = at(2026, 11, 17, 12);
    expect(dayLabel(at(2026, 11, 17, 1), now)).toBe("Today");
    expect(dayLabel(at(2026, 11, 16, 23), now)).toBe("Yesterday");
    expect(dayLabel(at(2026, 11, 10), now)).toBe("Tue 10 Nov");
    expect(dayLabel(at(2025, 12, 31), now)).toBe("Wed 31 Dec 2025");
  });
  test("sameDay", () => {
    expect(sameDay(at(2026, 1, 1, 0, 0, 1), at(2026, 1, 1, 23, 59))).toBe(true);
    expect(sameDay(at(2026, 1, 1, 23, 59), at(2026, 1, 2, 0, 1))).toBe(false);
  });
});

describe("toText", () => {
  test("one aligned line per entry, trailing newline; empty gives empty", () => {
    const t = at(2026, 1, 2, 3, 4, 5);
    expect(toText([row(1, "info", "hello", t), row(2, "error", "boom", t)])).toBe("2026-01-02 03:04:05  INFO  hello\n2026-01-02 03:04:05  ERROR boom\n");
    expect(toText([])).toBe("");
  });
});

describe("splitMatch", () => {
  test("highlights every case-insensitive occurrence, preserving the original text", () => {
    const segs = splitMatch("Connected to server; connection ok", "connect");
    expect(segs.map((s) => s.text).join("")).toBe("Connected to server; connection ok");
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(["Connect", "connect"]);
  });
  test("no query or no match returns the text untouched", () => {
    expect(splitMatch("abc", "")).toEqual([{ text: "abc", hit: false }]);
    expect(splitMatch("abc", "zzz")).toEqual([{ text: "abc", hit: false }]);
  });
  test("regex metacharacters are plain text", () => {
    expect(splitMatch("a.b*c(d)", ".b*c(").filter((s) => s.hit).map((s) => s.text)).toEqual([".b*c("]);
    expect(splitMatch("aXb", ".")).toEqual([{ text: "aXb", hit: false }]);
  });
  test("a match at the very start or end", () => {
    expect(splitMatch("abab", "ab").map((s) => [s.text, s.hit])).toEqual([["ab", true], ["ab", true]]);
  });
});

describe("mergeRows", () => {
  test("de-duplicates by seq and sorts oldest to newest", () => {
    const merged = mergeRows([row(3), row(4)], [row(1), row(2), row(3, "warn", "updated")]);
    expect(merged.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(merged[2]!.msg).toBe("updated"); // the incoming copy wins
  });
  test("works from empty", () => { expect(mergeRows([], [row(2), row(1)]).map((r) => r.seq)).toEqual([1, 2]); });
});

describe("nearBottom", () => {
  test("within the slack counts as bottom", () => {
    expect(nearBottom(900, 100, 1000)).toBe(true);
    expect(nearBottom(860, 100, 1000)).toBe(true);
    expect(nearBottom(500, 100, 1000)).toBe(false);
  });
});
