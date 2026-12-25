import { expect, test } from "bun:test";
import type { Turn } from "../shared/agentchat.ts";
import { buildArgs } from "./agentchat.ts";
import { capability, capabilities, invoke } from "./bridge/registry.ts";
import type { Session } from "./bridge/types.ts";
import { MENTOR_ROLE, bringsBug, mentorTurn, wantsDone } from "./mentor.ts";
import { closeThreads, findTopic, importMentor, isOpen, mergeProfiles, startMentor, sweep } from "./mentor-record.ts";

const DAY = 86_400_000;
/** A thread of finished replies: each call is one learner message and what the mentor recorded for it. */
function chat() {
  const turns: Turn[] = [];
  let state = startMentor();
  const say = (prompt: string, ...records: Record<string, unknown>[]) => {
    const turn: Turn = { id: String(turns.length), prompt, attachments: [], startedAt: Date.now(), endedAt: 0, state: "running", blocks: [{ k: "text", text: "Reply" }], rev: 0 };
    turns.push(turn);
    const m = mentorTurn(state, "a", turn, true, () => turns, () => turns);
    try { for (const r of records) m.hooks.record(r); }
    finally { turn.state = "done"; state = m.finish(state) ?? state; for (const t of turns) t.startedAt -= 10; for (const t of state.topics) if (t.asked) t.asked -= 10; }
  };
  return { say, get: () => state, topic: (n: string) => findTopic(state, n)! };
}
const ask = (topic: string, result = "ask") => ({ result, topic, feedback: "Why", question: `Explain ${topic}?` });

test("a question the learner moves past closes and is kept in the journal", () => {
  const c = chat();
  c.say("hi", ask("Caches"));
  c.say("one"); c.say("two");
  expect(isOpen(c.topic("Caches"))).toBe(true);
  c.say("three");
  expect(c.topic("Caches").phase).toBe("explore");
  expect(c.get().notes).toMatchObject([{ kind: "question", topic: "Caches", reason: "moved on", text: "Explain Caches?" }]);
});

test("questions are spaced out, unless the learner asks for one", () => {
  const c = chat();
  c.say("hi", ask("Caches"));
  expect(() => c.say("please don't quiz me", ask("Locks"))).toThrow("Too soon");
  c.say("quiz me on locks", ask("Locks"));
  expect(isOpen(c.topic("Locks"))).toBe(true);
  expect(isOpen(c.topic("Caches"))).toBe(false); // replaced
  expect(() => c.say("quiz me", ask("Queues"), ask("Trees"))).toThrow("One question");
});

test("a stop survives moving on and time, and can be skipped", () => {
  const c = chat();
  c.say("hi", ask("Migrations", "stop"));
  for (const m of ["1", "2", "3", "4"]) c.say(m);
  sweep(c.get(), Date.now() + 30 * DAY);
  closeThreads(c.get(), new Set(["a"]));
  expect(c.topic("Migrations")).toMatchObject({ hold: true, phase: "explain" });
  c.say("skip it", { result: "park", topic: "Migrations", feedback: "Learner chose to skip" });
  expect(c.topic("Migrations").hold).toBeUndefined();
  expect(c.get().notes![0]).toMatchObject({ reason: "skipped", text: "Explain Migrations?" });
});

test("old questions time out, and a late answer still counts", () => {
  const c = chat();
  c.say("hi", ask("Caches"));
  expect(sweep(c.get(), Date.now() + DAY)).toBe(false);
  expect(sweep(c.get(), Date.now() + 3 * DAY)).toBe(true);
  c.say("The writer must drop the key first", { result: "practice", topic: "Caches", feedback: "Sound", question: "Try it", rating: 3, evidence: "writer must drop the key first" });
  expect(c.topic("Caches")).toMatchObject({ phase: "practice", closed: undefined });
  expect(c.get().checks).toHaveLength(1);
});

test("notes ask nothing, open no topic and survive a handover", () => {
  const c = chat();
  c.say("done", { result: "observe", aspect: "work", topic: "Debugging", feedback: "Reproduces before fixing" }, { result: "log", topic: "Rename", work: "Chat", feedback: "Fixed the key" });
  expect(c.get().topics).toHaveLength(0);
  expect(importMentor(JSON.parse(JSON.stringify(c.get())), "b").notes).toEqual(c.get().notes);
  expect(() => c.say("x", { result: "observe", aspect: "work", topic: "D", feedback: "F", question: "Q?" })).toThrow();
});


const trait = (name: string, more = {}) => ({ result: "observe", aspect: "pattern", topic: name, feedback: "Ships before testing", ...more });
test("seeing a trait again strengthens it, and the learner can have it removed", () => {
  const c = chat();
  c.say("just push it", trait("Rushes", { evidence: "just push it" }));
  c.say("push again", trait("rushes", { feedback: "Asks to push untested work" }));
  expect(c.get().traits).toMatchObject([{ name: "Rushes", seen: 2, text: "Asks to push untested work", evidence: "just push it" }]);
  expect(() => c.say("hi", trait("Rushes", { evidence: "never said this" }))).toThrow("Quote");
  expect(() => c.say("hi", trait("Rushes", { aspect: undefined }))).toThrow("aspect");
  expect(importMentor(JSON.parse(JSON.stringify(c.get())), "b").traits).toEqual(c.get().traits);
  c.say("that's wrong", { result: "forget", topic: "rushes", feedback: "Disputed" });
  expect(c.get().traits).toEqual([]);
});

test("profiles combine across conversations without counting a fork twice", () => {
  const a = chat(), b = chat();
  a.say("x", trait("Rushes")); b.say("x", trait("Rushes"));
  b.get().traits![0]!.first += 5;
  const fork = importMentor(JSON.parse(JSON.stringify(a.get())), "f");
  expect(mergeProfiles([a.get(), fork, b.get()]).traits).toMatchObject([{ name: "Rushes", seen: 2 }]);
});

test("a mentor can read other conversations but never act on them", async () => {
  const s = { mode: "chat", hooks: { mentor: { status() {}, record() {} } } } as unknown as Session;
  const full = capability("conversations")!;
  expect(capabilities(s).find((c) => c.id === "conversations")!.actions.map((a) => a.name).sort()).toEqual(["list", "profile", "read", "shared", "threads"]);
  for (const action of full.actions.filter((a) => !["list", "profile", "read", "shared", "threads"].includes(a.name))) {
    await expect(invoke(s, { cap: full, action }, {})).rejects.toThrow("not available");
  }
});

test("mentoring stays cheap: rules once, a short digest, then next to nothing", () => {
  const text = "Explains the invalidation order clearly but forgets the concurrent writer; next trace two writers racing on one key. ".repeat(2);
  const state = startMentor();
  state.profile = { goal: text, preferences: text, reflection: text };
  state.topics = Array.from({ length: 100 }, (_, i) => ({ topic: `Topic ${i} rename`, work: "Chat rename", question: "", feedback: text, attempts: 1, phase: "explore", thread: "a", at: 1 }));
  state.traits = Array.from({ length: 60 }, (_, i) => ({ name: `Trait ${i}`, aspect: "work", text, seen: 1, first: i, at: 1 }));
  const turn = { id: "t", prompt: "help me with the chat rename", attachments: [], startedAt: 2, endedAt: 0, state: "running", blocks: [], rev: 0 } as Turn;
  const sent = new Set<string>();
  const size = (fresh: boolean, prompt = turn.prompt) => mentorTurn(state, "a", { ...turn, prompt }, true, () => [], () => [], [state], sent, fresh).prompt.length;
  expect(MENTOR_ROLE.length).toBeLessThan(6000);
  expect(size(true)).toBeLessThan(3000);
  expect(size(false)).toBeLessThan(700);
  expect(size(false, "thanks")).toBeLessThan(100);
});

test("records on the last line are hidden, and one bad note does not cost the rest", () => {
  const turn: Turn = { id: "t", prompt: "I moved it into the writer", attachments: [], startedAt: 1, endedAt: 0, state: "running", blocks: [{ k: "text", text: "" }], rev: 0 };
  const m = mentorTurn(startMentor(), "a", turn, true, () => [turn], () => [turn]);
  const block = turn.blocks[0] as { text: string };
  for (const part of ["Good move.\nDORO", "KO_MENTOR: ", JSON.stringify([{ result: "observe", topic: "No aspect", feedback: "x" }, { result: "log", topic: "Cache", feedback: "Moved it" }])]) block.text = m.append(block.text, part);
  turn.state = "done";
  const next = m.finish(startMentor())!;
  expect(block.text.trim()).toBe("Good move.");
  expect(next.notes).toMatchObject([{ kind: "work", topic: "Cache" }]);
});

test("a mentor has the same access as any chat, and Codex resumes with the options resume takes", () => {
  const id = "01a2a9cf-3808-7272-8411-b0586dad56a3", o = { imageFiles: ["x.png"], claudeStreamInput: false, session: id };
  for (const [agent, flag] of [["claude-code", "--dangerously-skip-permissions"], ["codex", "--dangerously-bypass-approvals-and-sandbox"], ["opencode", "--auto"], ["antigravity", "--dangerously-skip-permissions"]] as const) {
    expect(buildArgs(agent, { ...o, mentor: true })).toContain(flag);
  }
  const args = buildArgs("codex", o);
  expect(args.slice(0, 2)).toEqual(["exec", "resume"]);
  expect(args.slice(-2)).toEqual([id, "-"]);
  for (const flag of ["--sandbox", "--color", "--ephemeral"]) expect(args).not.toContain(flag);
  expect(buildArgs("codex", { ...o, session: undefined })).not.toContain("resume");
});

test("asking the mentor to do the work is recognised, and a question is not", () => {
  for (const t of ["can you do it for me", "you do it", "ok then lets do it, and remove the field texture", "implement the clear method", "please do this yourself", "could you just write the tests"]) expect(wantsDone(t)).toBe(true);
  for (const t of ["why do we need a separate texture?", "how do masks work now?", "I think it returns the format", "thanks"]) expect(wantsDone(t)).toBe(false);
});

const grade = (topic: string, rating: number, evidence: string, more = {}) => ({ result: "grade", topic, rating, evidence, feedback: "Because", ...more });
test("a grade is saved without being asked for, and 4 or 5 need a sound explanation first", () => {
  const c = chat();
  c.say("It rereads the current height every round", grade("Filters", 5, "rereads the current height", { question: "Fix it" }));
  expect(c.get().checks[0]).toMatchObject({ rating: 3, result: "practice" });
  expect(c.topic("Filters").phase).toBe("practice");
  c.say("I swapped the buffers in the loop myself", grade("Filters", 4, "swapped the buffers"));
  expect(c.topic("Filters").phase).toBe("complete");
  c.say("Hm, maybe the shader does it instead", grade("Filters", 2, "maybe the shader", { question: "Which one?" }));
  expect(c.topic("Filters")).toMatchObject({ phase: "explain", demonstrated: {} });
  expect(c.get().checks.map((x) => x.rating)).toEqual([2, 4, 3]);
});

test("a wrong quote does not lose the grade, but a short yes cannot earn a good one", () => {
  const c = chat();
  c.say("It reads the old texture again", grade("Filters", 2, "words they never wrote"));
  expect(c.get().checks[0]).toMatchObject({ rating: 2, evidence: "It reads the old texture again" });
  expect(() => c.say("yes", grade("Filters", 3, "yes"))).toThrow("too short");
});

test("an answer that went ungraded can be graded with the next message", () => {
  const c = chat();
  c.say("hi", ask("Caches"));
  c.say("Because the writer never drops the old key");
  c.say("so what is next?", grade("Caches", 3, "writer never drops the old key"));
  expect(c.get().checks[0]).toMatchObject({ rating: 3, evidence: "writer never drops the old key" });
});

test("the learner sees the grade that was saved, and the mentor is told to grade an open question", () => {
  const state = startMentor(), t: Turn = { id: "t", prompt: "It rereads the current height every round", attachments: [], startedAt: 5, endedAt: 0, state: "running", blocks: [{ k: "text", text: "Not quite." }], rev: 0 };
  const m = mentorTurn(state, "a", t, true, () => [t], () => [t]);
  m.hooks.record(grade("Filters", 5, "rereads the current height", { question: "Fix it" }));
  t.state = "done";
  const next = m.finish(state)!;
  expect((t.blocks[0] as { text: string }).text).toContain("**3/5 · Filters**");
  expect(mentorTurn(next, "a", { ...t, id: "u", prompt: "can you do it for me" }, true, () => [t], () => [t], [], new Set(), false).prompt).toMatch(/Hold the gate[^]*grade it now/);
});

const hunt = (o: Record<string, unknown> = {}) => ({ result: "hunt", topic: "Texture is black", work: "Renderer", feedback: "Compared two frames", ...o });
test("a bug hunt grows over several replies, keeps its strongest hint and ends once", () => {
  const c = chat();
  c.say("the texture is black", hunt({ hints: 1 }));
  c.say("maybe the format?", hunt({ topic: "texture is  black", hints: 0 }));
  expect(c.get().hunts).toMatchObject([{ steps: 2, hints: 1, outcome: "open", thread: "a" }]);
  expect(() => c.say("got it", hunt({ outcome: "found" }))).toThrow("Rate how");
  c.say("the mips are never filled", hunt({ outcome: "found", rating: 4 }));
  expect(c.get().hunts).toMatchObject([{ steps: 3, hints: 1, outcome: "found", rating: 4 }]);
  expect(importMentor(JSON.parse(JSON.stringify(c.get())), "a").hunts).toEqual(c.get().hunts);
  c.say("black again", hunt()); // the same symptom later is a new bug
  expect(c.get().hunts).toHaveLength(2);
  expect(sweep(c.get(), Date.now() + 8 * DAY)).toBe(true);
  expect(c.get().hunts![0]!.outcome).toBe("dropped");
});

test("a cause the mentor gave away does not count as found", () => {
  const c = chat();
  c.say("why", hunt({ hints: 4 }));
  c.say("oh, the mips", hunt({ outcome: "found", rating: 5 }));
  expect(c.get().hunts).toMatchObject([{ outcome: "told", rating: 2 }]);
});

test("bringing a bug is recognised, and the open hunt is paced", () => {
  for (const s of ["the popup flickers", "it crashes on resize", "the texture doesn't show up", "I'm getting an error here", "why is the screen black"]) expect(bringsBug(s)).toBe(true);
  for (const s of ["explain mip levels", "add a button to the toolbar", "what does this function do", "why is it done this way"]) expect(bringsBug(s)).toBe(false);
  const state = startMentor();
  const turn = (prompt: string): Turn => ({ id: "t", prompt, attachments: [], startedAt: 1, endedAt: 0, state: "running", blocks: [], rev: 0 });
  const prompt = (p: string) => { const t = turn(p); return mentorTurn(state, "a", t, true, () => [t], () => [t]).prompt; };
  expect(prompt("it crashes on resize")).toContain("let them find it");
  state.hunts = [{ topic: "Crash on resize", work: "", thread: "a", first: 1, at: 1, steps: 2, hints: 1, outcome: "open", feedback: "" }];
  expect(prompt("so I logged the size")).toContain("step 3, hints given 1 of 4");
});
