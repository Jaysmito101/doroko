import { expect, test } from "bun:test";
import { characterText } from "../shared/character.ts";
import { cleanPersona, handleOf } from "../shared/persona.ts";
import { READY, SHELVES, browse, fromReady } from "./market.ts";

test("every ready-made agent is kept whole, none cut short or changed", () => {
  for (const r of READY) {
    const want = fromReady(r, "0123456789abcdef"), p = cleanPersona(want)!;
    expect(p, r.name).toMatchObject(want); // one that is too long would come back shorter
    expect(p.quirks, r.name).toHaveLength(4); expect(p.skill!.text.split("\n").length, r.name).toBeGreaterThan(5);
    expect(r.hello.length, r.name).toBeLessThanOrEqual(110); expect(characterText(p)).toContain(r.skill.title);
    expect(`${r.voice} ${r.quirks} ${r.skill.text} ${r.hello}`, r.name).not.toContain("—");
  }
});
test("they differ, and each shelf has some", () => {
  for (const f of ["name", "emoji", "field", "voice", "hello"] as const) expect(new Set(READY.map((r) => r[f])).size, f).toBe(READY.length);
  expect(new Set(READY.map((r) => r.skill.title)).size).toBe(READY.length); expect(new Set(READY.map((r) => handleOf(r.name))).size).toBe(READY.length);
  for (const [s] of SHELVES) expect(browse(s, "").length).toBeGreaterThan(6);
});
test("they are found by name, by where they are from and by what they are good at", () => {
  expect(browse("all", "witcher").map((r) => r.name)).toEqual(["Geralt of Rivia"]);
  expect(browse("all", "SECURITY").map((r) => r.name)).toContain("Motoko Kusanagi");
  expect(browse("games", "motoko")).toEqual([]); expect(browse("all", "")).toHaveLength(READY.length);
});
