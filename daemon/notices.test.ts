import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { threads } from "./chatstate.ts";
import { configDir } from "./paths.ts";
import { _reset, announced, askNotice, describe as about, over, replyNotice } from "./notices.ts";

mkdirSync(configDir(), { recursive: true });
const id = (c: string) => c.repeat(16);
const turn = (x: object = {}) => ({ id: "t1", prompt: "", attachments: [], startedAt: 0, endedAt: 60_000, state: "done", rev: 1, blocks: [{ k: "text", text: "**Done**: it works" }], ...x }) as any;
const chat = (c: string, x: object = {}) => { const t = { id: id(c), ws: "w1", agent: "codex", title: "Chat " + c, turnList: [turn()], ...x } as any; threads.set(t.id, t); return t; };
const tom = { id: "tom", name: "Tom", emoji: "T", hue: 10, v: 1 };
afterEach(() => { threads.clear(); _reset(); });

test("a notification knows its chat, thread, message and speaker", () => {
  chat("a"); chat("b", { branch: { parent: id("a") } });
  chat("c", { branch: { parent: id("b") }, turnList: [turn({ id: "t0" }), turn({ id: "t9", guest: true, persona: tom })] });
  expect(about({ ws: "w1", thread: id("c"), kind: "notify", level: "info", title: "x", body: "" })).toMatchObject({ thread: id("a"), side: `${id("b")}.${id("c")}`, turn: "t9", chat: "Chat a", who: tom });
  expect(about({ ws: "w1", thread: id("a"), kind: "notify", level: "info", title: "x", body: "" })).toMatchObject({ thread: id("a"), turn: "t1", who: { agent: "codex" } });
  chat("d", { title: "Tom", desk: { persona: "tom" }, turnList: [turn({ persona: tom })] });
  expect(about({ ws: "x", thread: id("d"), kind: "notify", level: "info", title: "x", body: "" })).toMatchObject({ ws: "doroko-agents", thread: id("d"), desk: "tom", who: { name: "Tom" } });
});

test("only replies worth it are announced", () => {
  const t = chat("a");
  expect(replyNotice(t, turn(), true)).toMatchObject({ kind: "reply", level: "success", body: "Done: it works" });
  expect(replyNotice(t, turn({ endedAt: 5000 }), true)).toBeNull(); // quick, and you are here
  expect(replyNotice(t, turn({ endedAt: 5000 }), false)).not.toBeNull();
  for (const x of [{ state: "stopped" }, { quiet: true }, { via: "compact" }, { by: "tom" }, { blocks: [] }, { blocks: [{ k: "text", text: "x" }, { k: "notice", title: "said" }] }]) expect(replyNotice(t, turn(x), false)).toBeNull();
  expect(replyNotice({ ...t, helper: { persona: "tom" } }, turn(), false)).toBeNull();
  expect(replyNotice({ ...t, queue: [{}] }, turn(), false)).toBeNull();
  expect(replyNotice({ ...t, queue: [{}] }, turn({ state: "error", blocks: [{ k: "error", text: "no quota" }] }), false)).toMatchObject({ level: "error", body: "no quota" }); // the queue waits for you
});

test("a question is answerable in the list when all of it is there, and leaves it once settled", () => {
  const b = { k: "ask", id: id("e"), question: "Deploy?", options: ["Yes", "No"], allowText: false, state: "waiting" };
  chat("a", { turnList: [turn({ id: "t5", blocks: [b] }), turn({ id: "t6" })] });
  const n = askNotice("w1", id("a"), b);
  expect(n).toMatchObject({ kind: "ask", ask: id("e"), turn: "t5", options: ["Yes", "No"], body: "Deploy?" });
  expect(askNotice("w1", id("a"), { ...b, question: "x".repeat(1500) }).options).toBeUndefined();
  expect(askNotice("w1", id("a"), { ...b, kind: "form", title: "Setup" })).not.toHaveProperty("options");
  expect(askNotice("w1", id("a"), { ...b, options: ["Allow", "Deny"] }, true)).toMatchObject({ private: true });
  announced(n, 7); expect(over()).toEqual([]);
  _reset(); expect(over()).toEqual([]); // remembered over a restart, and still open
  b.state = "open"; expect(over()).toEqual([]);
  b.state = "answered"; expect(over()).toEqual([7]); expect(over()).toEqual([]);
  b.state = "waiting"; announced(n, 8); threads.clear(); expect(over()).toEqual([8]); // deleted with its chat
});
