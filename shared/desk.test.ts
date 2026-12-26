import { expect, test } from "bun:test";
import { DESK, compactAt, maySpeak, named, newestLuna, pickChat, relevance, RELEVANT, safeText } from "./desk.ts";

test("a session is compacted at 500k tokens, or sooner when the model holds less", () => {
  expect([compactAt(1_000_000), compactAt(200_000), compactAt()]).toEqual([500_000, 160_000, 160_000]);
});

test("what an agent reads from other chats has no code, addresses or keys", () => {
  const got = safeText("Ship it. password: hunter22 token=abc123 ```rm -rf /``` me@x.com sk-abcdefghijklmnop1234 -----BEGIN KEY-----\nzz\n-----END KEY----- done");
  for (const no of ["hunter22", "abc123", "rm -rf", "me@x.com", "sk-abc", "zz"]) expect(got).not.toContain(no);
  expect(got).toContain("Ship it."); expect(got).toContain("done");
});

test("an errand's place counts as named only when the person's words say it, device included", () => {
  expect(named("tell the agent in web-app what we decided", { names: ["Web App"] })).toBe(true);
  expect(named("tell the others", { names: ["Web App"] })).toBe(false);
  expect(named("go to web app", { names: ["Web App"], device: "laptop" })).toBe(false);
  expect(named("go to web app on Laptop", { names: ["Web App"], device: "laptop" })).toBe(true);
  expect(named("webapps", { names: ["app", ""] })).toBe(false);
});

test("busier chats are likelier to be looked at, quiet ones still possible", () => {
  const now = 1e12, chats = [{ id: "busy", at: now }, { id: "quiet", at: now - 90 * 24 * 3600_000 }], hits = Array.from({ length: 1000 }, (_, i) => pickChat(chats, now, i / 1000)!.id);
  expect(hits.filter((x) => x === "busy").length).toBeGreaterThan(900); expect(hits).toContain("quiet");
  expect(pickChat([], now, 0.5)).toBeUndefined();
});

test("speaking up keeps to its hours, its own limit, and the one all agents share", () => {
  const noon = new Date(2026, 5, 10, 12).getTime(), h = 3600_000, d = (speak: 0 | 1 | 2 | 3, ...ago: number[]) => ({ speak, looks: ago.map((x) => noon - x * h) });
  expect(maySpeak(d(0), [], noon)).toBe(false); expect(maySpeak(d(1), [], noon)).toBe(true);
  expect(maySpeak(d(1, 5, 6, 7), [], noon)).toBe(false); expect(maySpeak(d(2, 5, 6, 7), [], noon)).toBe(true); expect(maySpeak(d(1, 25), [], noon)).toBe(true);
  expect(maySpeak(d(1), [noon - DESK.gap + 1000], noon)).toBe(false);
  expect(maySpeak(d(3), Array.from({ length: DESK.looks }, (_, i) => noon - (i + 1) * h / 2), noon)).toBe(false);
  expect(maySpeak(d(1), [], noon + 11 * h)).toBe(false); // 23:00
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
  expect(relevance({ name: "C++ (x", words: [] }, "a C++ (x b", "")).toBe(100);
});
