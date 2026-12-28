import { expect, test } from "bun:test";
import { adopt, chatIsNew, isNew, seenAt } from "./unread.ts";

test("new: what ended after you last looked, not what is being written or older than the first visit", () => {
  const seen = (m: Record<string, number>) => (id: string) => m[id] ?? 0, t = { id: "a", updatedAt: 50, turns: 2 };
  expect(isNew(t, 10, seen({}))).toBe(true); expect(isNew(t, 60, seen({}))).toBe(false); expect(isNew(t, 10, seen({ a: 55 }))).toBe(false);
  expect(isNew({ ...t, running: true }, 10, seen({}))).toBe(false); expect(isNew({ ...t, turns: 0 }, 10, seen({}))).toBe(false);
  const chat = { ...t, threads: [{ id: "k", updatedAt: 80, turns: 1 }] };
  // a thread inside a thread counts, until it, its chat, or the chat's own newer message was read
  const deep = { ...t, at: 50, threads: [{ id: "k", updatedAt: 0, at: 40, turns: 1, below: [{ id: "g", at: 90 }] }] };
  expect(chatIsNew(deep, 10, seen({ a: 60, k: 60 }))).toBe(true); expect(chatIsNew(deep, 10, seen({ a: 60, g: 90 }))).toBe(false); expect(chatIsNew(deep, 10, seen({ k: 60, g: 90 }))).toBe(true);
  expect(isNew({ ...t, updatedAt: 99, at: 50 }, 10, seen({ a: 60 }))).toBe(false); // a reaction or a rename is not a message
  expect(chatIsNew(chat, 10, seen({ a: 60 }))).toBe(true); expect(chatIsNew(chat, 10, seen({ a: 60, k: 90 }))).toBe(false); expect(chatIsNew(chat, 10, seen({ a: 90 }))).toBe(false);
});

test("what another browser has read is read here, and never the other way round", () => {
  const store = new Map<string, string>(), had = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } });
  try {
    const a = "a".repeat(16), b = "b".repeat(16);
    store.set("doroko-chat-seen-" + a, "50"); store.set("doroko-unread-since", "20");
    expect(adopt({ since: 10, at: { [a]: 40, [b]: 70 } })).toBe(true);
    expect([seenAt(a), seenAt(b), store.get("doroko-unread-since")]).toEqual([50, 70, "10"]);
    expect(adopt({ since: 30, at: { [a]: 40 } })).toBe(false);
  } finally { Object.defineProperty(globalThis, "localStorage", { configurable: true, value: had }); }
});
