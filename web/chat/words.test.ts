import { expect, test } from "bun:test";
import { WORDS, wordAt, type Mood } from "./words.ts";

test("every word comes up once before any repeats", () => {
  for (const mood of Object.keys(WORDS) as Mood[]) {
    const n = WORDS[mood].length;
    expect(new Set(Array.from({ length: n }, (_, i) => wordAt(mood, 1_700_000_123_456, i))).size).toBe(n);
  }
});
