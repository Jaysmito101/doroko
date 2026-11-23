import { expect, test } from "bun:test";
import { matchOptions, matchRanges } from "./selectmatch.ts";

const o = (label: string, hint?: string) => ({ value: label, label, hint });
const branches = ["improve-logging", "main", "feature/pr-search", "fix/login", "release/2.0", "pr-cleanup"].map((x) => o(x));

test("empty query keeps every option in order", () => {
  expect(matchOptions(branches, "  ")).toEqual(branches);
});

test("ranks exact, prefix, word start, then anywhere", () => {
  expect(matchOptions(branches, "pr").map((x) => x.label)).toEqual(["pr-cleanup", "feature/pr-search", "improve-logging"]);
  expect(matchOptions(branches, "main").map((x) => x.label)).toEqual(["main"]);
});

test("every word must match, in any order, including the hint", () => {
  expect(matchOptions(branches, "search feature").map((x) => x.label)).toEqual(["feature/pr-search"]);
  expect(matchOptions([o("laptop", "Online"), o("desktop", "Offline")], "online").map((x) => x.label)).toEqual(["laptop"]);
  expect(matchOptions(branches, "nothing-like-this")).toEqual([]);
});

test("highlight ranges merge and stay inside the text", () => {
  expect(matchRanges("feature/pr-search", "pr search")).toEqual([[8, 10], [11, 17]]);
  expect(matchRanges("abcdef", "abc bcd")).toEqual([[0, 4]]);
  expect(matchRanges("abc", "zzz")).toEqual([]);
});
