import { expect, test } from "bun:test";
import type { Turn } from "../shared/agentchat.ts";
import { MEMORY, readMemory, remembered, searchMemory } from "./deskmemory.ts";

const turn = (id: string, prompt: string, text: string, over: object = {}) => ({ id, prompt, attachments: [], startedAt: Date.UTC(2026, 11, 1), endedAt: 2, state: "done", rev: 1, blocks: [{ k: "text", text }], ...over }) as unknown as Turn;
const place = (thread: string, title: string) => ({ place: { thread, title, ws: "w", wsName: "api" } });
const turns = [
  turn("a1", "why is the login slow?", "The session table has no index. password: hunter22", place("t1", "Slow login")),
  turn("a2", "pick a colour", "Teal, because red reads as an error."),
  turn("a3", "secret plan", "The hidden login answer", place("t2", "Closed")),
  turn("a4", "", "summary of the login work", { via: "compact" }),
  turn("a5", "login again", "", { state: "running" }),
];
const mine = remembered(turns, 0, (t) => t === "t2");

test("only finished talk is remembered, without closed chats and what came before a fresh start", () => {
  expect(mine.map((t) => t.id)).toEqual(["a1", "a2"]);
  expect(remembered(turns, 1, () => false).map((t) => t.id)).toEqual(["a2", "a3"]);
});

test("a search finds it by other forms of the words, briefly and without keys", () => {
  const got = searchMemory(mine, "what did we decide about indexes for logins?");
  expect(got).toContain('a1 · 2026-12-01 · "Slow login" (api)'); expect(got).toContain("no index"); expect(got).not.toContain("hunter22"); expect(got).not.toContain("a2 ·");
  expect(searchMemory(mine, "kubernetes")).toContain("Nothing"); expect(searchMemory(mine, "what about the")).toContain("specific");
  const many = Array.from({ length: 300 }, (_, i) => turn("m" + i, "deploy " + i, "deploy ".repeat(2000)));
  expect(searchMemory(many, "deploy").length).toBeLessThan(MEMORY.hits * (MEMORY.snippet + 80) + 200);
});

test("one can be read in full, up to a limit", () => {
  expect(readMemory(mine, "a2")).toContain("red reads as an error"); expect(readMemory(mine, "a3")).toBeNull();
  expect(readMemory([turn("x", "q".repeat(9000), "b ".repeat(9000))], "x")!.length).toBeLessThan(MEMORY.read + 200);
});
