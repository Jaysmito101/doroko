import { expect, test } from "bun:test";
import { readThreadControls, THREAD_CONTROLS_KEY, writeThreadControls, type ThreadControls } from "./threadprefs.ts";

const store = (entries: Record<string, string> = {}) => {
  const values = new Map(Object.entries(entries));
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, values };
};

test("Threads controls persist as a four-field browser preference and restore when reopened", () => {
  const storage = store(), controls: ThreadControls = { q: "agent error", show: "ask", who: "agent-1", sort: "replies" };
  writeThreadControls(controls, storage);
  expect(JSON.parse(storage.values.get(THREAD_CONTROLS_KEY)!)).toEqual(controls);
  expect(readThreadControls(["agent-1"], storage)).toEqual(controls);
});

test("restored controls are checked against current options and the search limit", () => {
  const storage = store({ [THREAD_CONTROLS_KEY]: JSON.stringify({ q: "x".repeat(120), show: "missing", who: "gone", sort: "missing" }), "doroko-threads-sort": "latest" });
  expect(readThreadControls(["agent-1"], storage)).toEqual({ q: "x".repeat(100), show: "all", who: "", sort: "latest" });
});

test("a malformed record uses defaults and preserves a valid legacy sort", () => {
  const storage = store({ [THREAD_CONTROLS_KEY]: "{not json", "doroko-threads-sort": "replies" });
  expect(readThreadControls([], storage)).toEqual({ q: "", show: "all", who: "", sort: "replies" });
});

test("unavailable storage falls back safely for both read and write", () => {
  const storage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  expect(readThreadControls([], storage)).toEqual({ q: "", show: "all", who: "", sort: "tree" });
  expect(() => writeThreadControls({ q: "query", show: "all", who: "", sort: "tree" }, storage)).not.toThrow();
});
