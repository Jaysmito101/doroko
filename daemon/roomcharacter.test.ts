import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const top = realpathSync(mkdtempSync(join(tmpdir(), "doroko-char-"))), KEYS = ["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const, saved = KEYS.map((k) => process.env[k]);
for (const k of KEYS) process.env[k] = k === "HOME" || k === "USERPROFILE" ? top : join(top, "config");
const C = await import("./roomcharacter.ts"), R = await import("./rooms.ts"), P = await import("./policy.ts"), home = !P.inDeny(join(top, "x"));
afterAll(() => { KEYS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); rmSync(top, { recursive: true, force: true }); });

const edit = (root: string, path: string, a: string, b: string) => { const t = R.roomText(root, path); expect(t).toContain(a); R.roomWrite(root, path, t.replace(a, () => b)); };
test.if(home)("an agent's character is a file it can grow in, and the person has the last word", () => {
  const root = join(top, "a"); mkdirSync(root);
  let p: any = { name: "Pim", work: ["bugs"], strength: 2, hue: 40, voice: "You hum while you work.", quirks: ["Counts to three", "Quotes the weather"], pinned: ["Counts to three"], skill: { title: "Slow look", when: "a bug", text: "Read it twice.\nThen act." }, history: [{ at: Date.UTC(2026, 0, 5, 12), what: "learned", text: "Asks first" }] };
  const go = (may = true) => { const v = C.syncCharacter(root, p, may); if (v) p = { ...p, ...v }; return v; }, text = () => R.roomText(root, C.CHARACTER);
  expect(go()).toBeUndefined(); const first = text();
  for (const s of ["## Voice\nYou hum while you work.", "- Counts to three (kept)", "## Method: Slow look\nWhen: a bug\nRead it twice.", "- 2026-01-05: I learned: Asks first"]) expect(first).toContain(s);
  expect(go()).toBeUndefined(); expect(text()).toBe(first);
  unlinkSync(join(root, ".character.json")); expect(go()).toBeUndefined(); expect(text()).toBe(first); // moved to another device
  // it grows by itself, but cannot drop what the person pinned
  edit(root, C.CHARACTER, "You hum while you work.", "You hum, softer now."); edit(root, C.CHARACTER, "- Counts to three (kept)\n- Quotes the weather", "- Names the wind");
  expect(go()).toEqual({ voice: "You hum, softer now.", quirks: ["Counts to three", "Names the wind"] }); expect(text()).toContain("- Counts to three (kept)\n- Names the wind"); expect(go()).toBeUndefined();
  // the person's change wins over one made at the same time, and new history is added once
  edit(root, C.CHARACTER, "softer now", "louder now"); p = { ...p, voice: "You whisper.", history: [{ at: Date.UTC(2026, 0, 9, 12), what: "deeper", text: "Calmer" }, ...p.history] };
  expect(go()).toBeUndefined(); expect(text()).toContain("## Voice\nYou whisper."); expect(text().match(/I learned: Asks first/g)!.length).toBe(1); expect(text().trimEnd()).toEndWith("- 2026-01-09: I grew: Calmer");
  // with learning off the file cannot change it, and a lost file or voice is written again
  edit(root, C.CHARACTER, "You whisper.", "You shout."); expect(go(false)).toBeUndefined(); expect(text()).toContain("You whisper.");
  edit(root, C.CHARACTER, "You whisper.", ""); expect(go()).toBeUndefined(); expect(text()).toContain("You whisper."); unlinkSync(join(root, C.CHARACTER)); expect(go()).toBeUndefined(); expect(text()).toContain("- Names the wind");
});

test("the person changes the agent by editing its file", async () => {
  const { characterEdit, characterText, mergeCharacter } = await import("../shared/character.ts");
  const p: any = { name: "Pim", work: ["bugs", "tests"], strength: 2, hue: 40, voice: "You hum.", quirks: ["Counts to three", "Names the wind"], pinned: ["Counts to three"], skill: { title: "Slow look", when: "a bug", text: "Read it twice." }, history: [] };
  const text = characterText(p), change = (...s: [string, string][]) => characterEdit(p, s.reduce((t, [a, b]) => { expect(t).toContain(a); return t.replace(a, b); }, text));
  expect(change()).toEqual({}); expect(characterEdit(p, text.replaceAll("\n", "\r\n"))).toEqual({});
  expect(change(["Name: Pim", "Name: Pom"], ["Good at: bugs, tests", "Good at: Bugs, docs"], ["Strength: clear", "Strength: full"], ["Colour: 40", "Colour: 200"])).toEqual({ name: "Pom", work: ["bugs", "docs"], strength: 3, hue: 200 });
  expect(change(["- Counts to three (kept)", "- Counts to three"], ["- Names the wind", "- Names the wind (kept)"])).toEqual({ pinned: ["Names the wind"] });
  expect(change(["- Counts to three (kept)\n- Names the wind\n", "- Whistles\n"])).toEqual({ quirks: ["Whistles"], pinned: undefined }); expect(change(["## Method: Slow look\nWhen: a bug\nRead it twice.", ""])).toEqual({ skill: undefined });
  expect(() => change(["You hum.", ""])).toThrow("voice"); expect(() => change(["Name: Pim", "Name:"])).toThrow("name");
  // what is the person's alone goes back when the agent changes it
  const was = mergeCharacter(undefined, p, undefined, true).state, r = mergeCharacter(text.replace("Name: Pim", "Name: Boss").replace("Strength: clear", "Strength: full").replace("- Names the wind", "- Names the wind (kept)").replace("You hum.", "You hum, softer."), p, was, true);
  expect(r.patch).toEqual({ voice: "You hum, softer." }); for (const s of ["Name: Pim", "Strength: clear", "- Names the wind\n", "You hum, softer."]) expect(r.text).toContain(s);
});
