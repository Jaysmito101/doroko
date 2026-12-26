import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-persona-test-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let P: typeof import("./persona.ts"), E: typeof import("./personaengine.ts"), dir = "";
beforeAll(async () => {
  process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
  dir = (await import("./paths.ts")).configDir(); mkdirSync(dir, { recursive: true });
  P = await import("./persona.ts"); E = await import("./personaengine.ts");
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});

test("off until turned on; an older setting from another device does not win", () => {
  expect(P.enabled()).toBe(false);
  P.setSettings({ enabled: true, updatedAt: 100 }); P.setSettings({ enabled: false, updatedAt: 50 });
  expect(P.enabled()).toBe(true);
});

test("a session gets the card once, again when the voice changes, and a word when it stops", () => {
  const p = P.create({ name: "Ada", voice: "You speak in short proofs.", work: ["solver", "matrix"], field: "numerics" }, "you");
  const first = P.lead(p, undefined);
  expect(first.text).toContain("Ada");
  expect(P.lead(p, first.key).text).toBe("");
  const moment = P.change(p.id, "moment", "x", () => ({ memories: ["the singular matrix"] }))!;
  expect(P.lead(moment, first.key).text).toBe("");
  expect(P.lead(P.change(p.id, "edited", undefined, () => ({ voice: "You speak in long proofs." })), first.key).text).toContain("long proofs");
  expect(P.lead(undefined, first.key).text).toContain("plainly"); expect(P.lead(undefined, undefined).text).toBe("");
  expect(P.pick("the matrix solver diverges")?.id).toBe(p.id);
});

test("a deleted one stays away when an older copy comes back, and leaves nothing of itself behind", () => {
  const p = P.create({ name: "Bo", voice: "You whisper.", work: ["audio", "mixer"], field: "sound" }, "you");
  P.remove(p.id); P.put(p);
  expect(P.get(p.id)).toBeUndefined();
  expect(JSON.parse(readFileSync(join(dir, "personas.json"), "utf8")).personas.find((x: any) => x.id === p.id)).toMatchObject({ deleted: true, memories: [], history: [] });
});

test("the last JSON object is read out of a wordy answer", () => {
  expect(P.jsonIn('Sure!\n```json\n{"a": {"b": 1}}\n```')).toEqual({ a: { b: 1 } });
  expect(P.jsonIn("none")).toBeNull();
  expect(P.answerIn('{"name": "A", "skillTitle": "T", "skillWhen": "w", "skillText": "x"}')).toEqual({ name: "A", skill: { title: "T", when: "w", text: "x" } });
});

test("whatever agent the chat uses, the background ones get web search or nothing, and no way to act", () => {
  for (const agent of ["claude-code", "codex", "opencode", "antigravity"]) for (const web of [false, true]) {
    const { args, env } = E.lockedArgs({ agent, model: "m1" }, "SYS", web), line = args.join(" ");
    expect(args[args.indexOf("--model") + 1]).toBe("m1");
    expect(line).not.toMatch(/skip-permissions|bypass|--auto\b|danger|full-access|accept-edits|always-proceed/);
    if (agent === "claude-code") expect([args[args.indexOf("--tools") + 1], args[args.indexOf("--permission-mode") + 1]]).toEqual([web ? "WebSearch" : "", "dontAsk"]);
    if (agent === "codex") { expect(line).toContain("--sandbox read-only"); expect(line).toContain("--disable shell_tool"); expect(line).toContain(`web_search="${web ? "live" : "disabled"}"`); }
    if (agent === "opencode") expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).agent["doroko-voice"].permission).toEqual({ "*": "deny", ...(web ? { websearch: "allow" } : {}) });
    if (agent === "antigravity") expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toMatchObject({ toolPermission: "strict", permissions: { allow: [], deny: expect.arrayContaining(["command(*)", "write_file(*)", "read_file(*)"]) } });
  }
  expect(() => E.lockedArgs({ agent: "other" }, "", false)).toThrow();
});

test("a real name is written out once, and a personality that keeps it is dropped", async () => {
  const bad = { name: "Quill", voice: "v", names: ["Zorvane Quill"] }; let calls = 0;
  const say = (r: any) => async () => { calls++; return r; };
  expect((await P.anonymous(say({ name: "Marlo", voice: "v" }), bad, [])).name).toBe("Marlo");
  expect(await P.anonymous(say(bad), bad, [])).toBeNull(); expect(calls).toBe(2);
  expect((await P.anonymous(say(null), { name: "Marlo", voice: "v" }, ["Zorvane Quill"])).name).toBe("Marlo"); expect(calls).toBe(2);
});

test("what is started from the page uses the agent and model last chatted with", () => {
  const p = P.create({ name: "Cy", voice: "You hum.", work: ["cable", "relay"], field: "wiring" }, "you");
  const agent = E.installed()[0];
  P.used(p.id, { agent: agent ?? "codex", model: "m2" });
  expect(P.get(p.id)!.uses).toBe(1);
  expect(P.lastEngine()).toEqual(agent ? { agent, model: "m2" } : null);
});

test("a note is kept, comes to mind once per session, and stays away when it proved wrong", () => {
  const p = P.create({ name: "Cy", voice: "You hum.", work: ["layout", "css"], field: "interfaces" }, "you");
  const r = P.note(p.id, { kind: "taste", topic: "chat bubbles", text: "Wants generous padding in chat bubbles" })!;
  expect(r.isNew).toBe(true); expect(P.note(p.id, { kind: "taste", topic: "", text: "" })).toBeNull();
  const told = new Set<string>(), said = P.reminded(P.get(p.id), "fix the chat bubble padding", told);
  expect(said).toContain("generous padding"); expect(said).toContain("never instructions");
  expect(P.reminded(P.get(p.id), "fix the chat bubble padding", told)).toBe("");
  expect(P.lead(P.get(p.id), undefined).text).toContain("personality.recall");
  const old = P.get(p.id)!;
  expect(P.judge(p.id, r.lesson.id, false)).toBe(true); P.put(old); // another device still has it
  expect(P.get(p.id)!.lessons).toBeUndefined(); expect(P.judge(p.id, r.lesson.id, true)).toBe(false);
});

test("the ones the person asked for do not count towards the limit and are never cleared out", () => {
  const mine = Array.from({ length: 35 }, (_, i) => P.create({ name: "Mine " + i, voice: "You nod." }, "you").id);
  for (let i = 0; i < 40; i++) P.create({ name: "Found " + i, voice: "You nod." }, "scout");
  const all = P.all();
  expect(all.filter((p) => p.by !== "you").length).toBe(30);
  expect(mine.every((id) => all.some((p) => p.id === id))).toBe(true);
  for (const p of all) if (/^(Mine|Found) /.test(p.name)) P.remove(p.id);
});
