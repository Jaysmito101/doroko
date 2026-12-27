import { expect, test } from "bun:test";
import { DESK, compactAt, maySpeak, mentions, newestLuna, pickChat, relevance, RELEVANT, repeats, safeText } from "./desk.ts";

test("a session is compacted at 500k tokens, or sooner when the model holds less", () => {
  expect([compactAt(1_000_000), compactAt(200_000), compactAt()]).toEqual([500_000, 160_000, 160_000]);
});

test("what an agent reads from other chats has no code, addresses or keys", () => {
  const got = safeText("Ship it. password: hunter22 token=abc123 ```rm -rf /``` me@x.com sk-abcdefghijklmnop1234 -----BEGIN KEY-----\nzz\n-----END KEY----- done");
  for (const no of ["hunter22", "abc123", "rm -rf", "me@x.com", "sk-abc", "zz"]) expect(got).not.toContain(no);
  expect(got).toContain("Ship it."); expect(got).toContain("done");
});

test("busier chats are likelier to be looked at, quiet ones still possible", () => {
  const now = 1e12, chats = [{ id: "busy", at: now }, { id: "quiet", at: now - 90 * 24 * 3600_000 }], hits = Array.from({ length: 1000 }, (_, i) => pickChat(chats, now, i / 1000)!.id);
  expect(hits.filter((x) => x === "busy").length).toBeGreaterThan(900); expect(hits).toContain("quiet");
  expect(pickChat([], now, 0.5)).toBeUndefined();
});

test("looking for something to say keeps to its own limit and the one all agents share, at any hour", () => {
  const noon = new Date(2026, 5, 10, 12).getTime(), h = 3600_000, d = (speak: 0 | 1 | 2 | 3, ...ago: number[]) => ({ speak, looks: ago.map((x) => noon - x * h) });
  expect(maySpeak(d(0), [], noon)).toBe(false); expect(maySpeak(d(1), [], noon)).toBe(true); expect(maySpeak(d(1), [], noon + 13 * h)).toBe(true);
  expect(maySpeak(d(1, 5, 6, 7), [], noon)).toBe(false); expect(maySpeak(d(2, 5, 6, 7), [], noon)).toBe(true); expect(maySpeak(d(1, 25), [], noon)).toBe(true);
  expect(maySpeak(d(1), [noon - DESK.gap + 1000], noon)).toBe(false);
  expect(maySpeak(d(3), Array.from({ length: DESK.looks }, (_, i) => noon - (i + 1) * h / 2), noon)).toBe(false);
});

test("an agent is mentioned however its name is accented, cut short or misspelt, and not by everyday words", () => {
  for (const said of ["ask Morrígan", "ask morrigan", "@morri", "MORRIGAN?", "morigan what now", "morrgian"]) expect(mentions("Morrígan", said)).toBe(true);
  for (const said of ["good morning", "tomorrow", "more", "organ", "mor"]) expect(mentions("Morrígan", said)).toBe(false);
  expect(mentions("The Emperor", "the build is red")).toBe(false); expect(mentions("The Emperor", "what would emperor do")).toBe(true);
  expect(mentions("Redeemer Queen", "redeemer?")).toBe(true); expect(mentions("Tom", "tom?")).toBe(true); expect(mentions("Tom", "too, atom, tim")).toBe(false);
});

test("a remark that says what another agent just said is told by its words", () => {
  const first = "The password is compared in plain text; hash it with argon2 first.";
  expect(repeats("Hash the password: it is compared as plain text.", first)).toBe(true);
  expect(repeats("Returning the whole user row leaks reset tokens.", first)).toBe(false); expect(repeats("", first)).toBe(false);
});

test("a look on Codex takes the newest Luna there is", () => {
  expect(newestLuna(["gpt-6.3-astra", "gpt-5.6-luna", "gpt-6-luna", "gpt-6.2-sol"])).toBe("gpt-6-luna");
  expect(newestLuna(["gpt-6-luna", "gpt-6.10-luna", "gpt-6.9-luna"])).toBe("gpt-6.10-luna");
  expect(newestLuna(["gpt-6.3-astra", "gpt-6-luna-preview"])).toBeUndefined();
});

test("whether a message concerns an agent is told from its words, without a model", () => {
  const p = { name: "Ada Reed", words: ["shader", "texture", "gpu", "code"] };
  expect(relevance(p, "The shader drops a texture", "")).toBeGreaterThanOrEqual(RELEVANT);
  expect(relevance(p, "Fix the shader", "done")).toBeLessThan(RELEVANT); expect(relevance(p, "Fix the shaders", "The GPU and its textures")).toBe(RELEVANT);
  expect(relevance(p, "Update this code please, thanks", "I updated the code")).toBe(0);
  expect(relevance(p, "what would Ada say?", "")).toBeGreaterThanOrEqual(100); expect(relevance(p, "Adaptive layout", "")).toBe(0);
  expect(relevance({ name: "Zib Farrow", words: [] }, "ask Zib Farrow", "")).toBe(100);
  const m = { name: "Morrígan", words: ["debugging", "regressions", "logs"] };
  expect(relevance(m, "can you debug the regresion", "")).toBe(4); expect(relevance(m, "look at the logs", "")).toBeLessThan(RELEVANT);
  expect(relevance(m, "look at the logs", "", "a regression to debug")).toBe(4); // what came before adds to it
  expect(relevance(m, "thanks, bye", "bye", "debugging a regression in the logs")).toBe(0); // but is not enough alone
  expect(relevance({ name: "C++ (x", words: [] }, "a C++ (x b", "")).toBe(100);
  // The reply being full of its words is not enough, and everyday chat words never count.
  expect(relevance(m, "push", "Debugging done, no regressions in the logs", "debugging logs")).toBe(0);
  const z = { name: "Zib", words: ["chat", "agents", "commit", "release", "popup", "layout"] };
  expect(relevance(z, "commit and push the agents chat release", "Committed the chat change")).toBe(0);
  expect(relevance(z, "fix the popup layout", "")).toBe(RELEVANT);
});

test("coming in uncalled takes words of one's own field, several of them", async () => {
  const { expertise, ownWords } = await import("./desk.ts");
  const terra = ["terrain", "erosion", "shader", "heightmap", "tests"], all = [terra, ["refactor", "tests", "legacy"], ["refactor", "review"], ["refactor", "logs"]], own = ownWords(terra, all), old = ownWords(all[1]!, all);
  expect(own).not.toContain("test"); expect(old).toHaveLength(1); // everyday words and what three of them do are nobody's own field
  const ask = "A faster erosion method for the heightmap, with tests; no refactoring of legacy code", reply = "The shader walks the terrain. Tests, workspace, review, building.";
  expect(expertise(own, ask, reply)).toBe(6); expect(expertise(old, ask, reply)).toBe(0);
  expect(expertise(own, "go on", `${reply} erosion heightmap`)).toBe(0); expect(expertise(own, "go on", `${reply} erosion heightmap`, true)).toBe(4); // among several the talk itself counts
  expect(expertise(own, "fix the shader", reply)).toBe(0); expect(expertise(own, "fix the shader", reply, true)).toBe(0);
});
