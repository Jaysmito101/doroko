import { expect, test } from "bun:test";
import { chatIsNew, isNew } from "./unread.ts";

test("new: what ended after you last looked, not what is being written or older than the first visit", () => {
  const seen = (m: Record<string, number>) => (id: string) => m[id] ?? 0, t = { id: "a", updatedAt: 50, turns: 2 };
  expect(isNew(t, 10, seen({}))).toBe(true); expect(isNew(t, 60, seen({}))).toBe(false); expect(isNew(t, 10, seen({ a: 55 }))).toBe(false);
  expect(isNew({ ...t, running: true }, 10, seen({}))).toBe(false); expect(isNew({ ...t, turns: 0 }, 10, seen({}))).toBe(false);
  const chat = { ...t, threads: [{ id: "k", updatedAt: 80, turns: 1 }] };
  expect(chatIsNew(chat, 10, seen({ a: 60 }))).toBe(true); expect(chatIsNew(chat, 10, seen({ a: 60, k: 90 }))).toBe(false); expect(chatIsNew(chat, 10, seen({ a: 90 }))).toBe(false);
});
