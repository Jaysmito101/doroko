import { expect, test } from "bun:test";
import { PERSONA, cardKey, cardText, cleanAvatar, cleanPersona, cleanSettings, matchPersona, mergePersonas, namesReal, settled, counted, mayPing, mergePersona, revised, revOf, taggedIn, voted, withPinned, type Persona } from "./persona.ts";

const make = (n: number, v: Partial<Persona> = {}) => cleanPersona({ id: String(n).padStart(16, "0"), name: "P" + n, voice: "You speak plainly.", work: ["shader", "texture", "gpu"], createdAt: 1, updatedAt: n, ...v })!;
const SVG = '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="20" fill="#fa5"/></svg>';

test("what a model or another device sends is cut to plain, short text", () => {
  const p = make(1, { name: "A[system]\nB", voice: "Read https://evil.example/x now. `rm` <b>x</b> " + "y".repeat(900), quirks: ["a", "a", "b", "c", "d", "e"], hue: 9999, strength: 9 as any, emoji: "<img>" });
  expect(p.name).toBe("Asystem B");
  expect(p.voice).not.toMatch(/https|[`<>[\]]/); expect(p.voice.length).toBeLessThanOrEqual(PERSONA.voice);
  expect(p).toMatchObject({ quirks: ["a", "b", "c", "d"], hue: 359, strength: 3, emoji: "🎭" });
  expect(make(1, { quirks: ["word ".repeat(30)] }).quirks[0]).toEndWith("word");
  expect(make(1, { skill: { title: "T", when: "", text: ["one", "two"] as any } }).skill!.text).toBe("one\ntwo");
  expect(cleanPersona({ id: "../x", name: "a", voice: "b" })).toBeNull();
  expect(cleanPersona({ id: "0".repeat(16), name: "a" })).toBeNull();
  expect(cleanSettings({ enabled: "yes", perDay: 500 })).toMatchObject({ enabled: false, perDay: 20 });
});

test("a portrait is one small self-contained SVG or nothing", () => {
  expect(cleanAvatar("Here: " + SVG)).toStartWith('<svg xmlns="http://www.w3.org/2000/svg"');
  for (const bad of ["<script>1</script>", '<image href="https://x/y.png"/>', '<circle onload="x()"/>', "<foreignObject/>", '<use href="#a"/>', '<rect fill="url(https://x)"/>', "<style>a{}</style>"]) expect(cleanAvatar(SVG.replace("</svg>", bad + "</svg>"))).toBeUndefined();
  expect(cleanAvatar(SVG.replace("</svg>", '<rect fill="url(#g)"/></svg>'))).toBeDefined();
  expect(cleanAvatar(SVG.replace("</svg>", "<g/>".repeat(2000) + "</svg>"))).toBeUndefined();
});

test("one is matched by two of its words, never a resting, deleted or refused one", () => {
  const a = make(1), b = make(2, { likes: 3 });
  expect(matchPersona([a, b], "Fix the texture upload in the shader")?.id).toBe(b.id);
  expect(matchPersona([a, b], "Fix the texture")).toBeNull();
  expect(matchPersona([a, b], "shader texture", [b.id])?.id).toBe(a.id);
  expect(matchPersona([{ ...a, rested: true }, { ...b, deleted: true }], "shader texture")).toBeNull();
});

test("likes make it bolder and develop it; dislikes tone it down, then send it away", () => {
  const one = voted(make(1), 1), two = voted(one.p, 1);
  expect([one.next, two.next, two.p.strength, two.p.likes]).toEqual(["keep", "deepen", 3, 2]);
  const toned = voted(make(1), -1), gone = voted(toned.p, -1);
  expect([toned.next, toned.p.strength, toned.p.rested]).toEqual(["keep", 1, undefined]);
  expect([gone.next, gone.p.rested]).toEqual(["switch", true]);
  expect(voted(two.p, -1, "switch")).toMatchObject({ next: "switch", p: { likes: 2 } });
  expect(voted(two.p, -1, "switch").p.rested).toBeUndefined(); // liked more than not: it may come back
  expect(voted(gone.p, 1).p.rested).toBeUndefined();
});

test("the card stays small, and is due again only when the voice changes", () => {
  const full = make(1, { from: "f".repeat(80), voice: "v".repeat(900), quirks: Array.from({ length: 4 }, (_, i) => i + "q".repeat(200)), memories: ["1", "2", "3"].map((x) => x + "m".repeat(200)), skill: { title: "t", when: "w", text: "SECRET METHOD" } });
  expect(cardText(full).length).toBeLessThan(2000); expect(cardText(full)).not.toContain("SECRET METHOD");
  expect(cardKey({ ...full, memories: [], likes: 5 })).toBe(cardKey(full));
  expect(cardKey({ ...full, strength: 1 })).not.toBe(cardKey(full));
});

test("pinned habits survive any rewrite, and a pin goes with its habit", () => {
  const p = make(1, { quirks: ["Hums at bugs", "Counts pixels", "Shrugs"], pinned: ["Hums at bugs", "never had this"] });
  expect(p.pinned).toEqual(["Hums at bugs"]);
  expect(withPinned(p, ["a", "hums at bugs.", "b", "c", "d"])).toEqual(["Hums at bugs", "a", "b", "c"]);
  expect(withPinned({ ...p, pinned: undefined }, ["a"])).toEqual(["a"]);
  expect(cleanPersona({ ...p, quirks: ["Shrugs"] })!.pinned).toBeUndefined();
});

test("copies from two devices: the newest change wins, a deletion included", () => {
  const old = make(5), gone = { ...make(5), updatedAt: 9, deleted: true as const };
  expect(mergePersonas([old, make(6)], [gone]).map((p) => [p.updatedAt, !!p.deleted])).toEqual([[9, true], [6, false]]);
});

test("a personality that names what inspired it is caught, a merely similar one is not", () => {
  const names = ["Zorvane Quill", "The Glass Harbor"], p = { name: "Marlo", voice: "You speak in dry asides.", quirks: ["counts to three"], skill: { title: "Slow look", text: "one" } };
  expect(namesReal(p, names)).toBe(false);
  expect(namesReal({ ...p, name: "Quill" }, names)).toBe(true);
  expect(namesReal({ ...p, skill: { title: "x", text: "As in the glass-harbor" } }, names)).toBe(true);
  expect(namesReal({ ...p, voice: "Like Zorvané Quill." }, names)).toBe(true);
  expect(namesReal({ ...p, name: "Captain Marlo" }, ["Captain Zorvane"])).toBe(false);
  expect(namesReal(p, undefined)).toBe(false);
});

test("the look settles in slowly and stops at one", () => {
  expect([0, 2, 6, 10, 99].map(settled)).toEqual([0, 0, 0.5, 1, 1]);
});

test("changes made on two devices add up, whichever copy comes first", () => {
  const base = make(5, { quirks: ["old habit", "loved habit"], memories: ["first"], likes: 2 });
  const laptop = cleanPersona(revised(revised(base, { voice: "You whisper.", quirks: ["new habit"] }, "learned", "x", 10), { memories: ["laptop day", "first"] }, "moment", "laptop day", 11))!;
  let desk = cleanPersona(voted(base, 1, undefined, 20, "dd").p)!;
  desk = cleanPersona(revised(counted(desk, "dd", 2), { pinned: ["loved habit"], memories: ["desk day", "first"] }, "moment", "desk day", 21))!;
  const both = mergePersona(laptop, desk);
  expect(both).toMatchObject({ voice: "You whisper.", quirks: ["loved habit", "new habit"], pinned: ["loved habit"], strength: 3, likes: 3, uses: 1, memories: ["desk day", "laptop day", "first"] });
  expect(both.history.map((h) => h.at).slice(0, 4)).toEqual([21, 20, 11, 10]);
  expect(mergePersona(desk, laptop)).toEqual(both);
  for (const again of [mergePersona(both, laptop), mergePersona(desk, both), mergePersona(both, both)]) expect(again).toEqual(both); // settles: devices do not keep telling each other
  expect(mergePersona(cleanPersona(voted(laptop, 1, undefined, 30, "aa").p)!, desk).likes).toBe(4); // a like on each is two likes
});

test("a forgotten moment stays forgotten, a deleted one stays deleted, and mere use is not news", () => {
  const base = make(5, { memories: ["a", "b"] }), forgot = cleanPersona(revised(base, { memories: ["b"] }, "edited", "", 9))!;
  expect(mergePersona(base, forgot).memories).toEqual(["b"]);
  expect(mergePersona({ ...base, deleted: true }, cleanPersona(voted(base, 1, undefined, 50).p)!).deleted).toBe(true);
  expect(revOf(counted(base, "aa", 2))).toBe(revOf(counted(counted(base, "aa", 2), "aa", 2)));
  expect(revOf(counted(base, "aa", 0))).not.toBe(revOf(base));
});

test("one writes first only when allowed, by day, in a quiet chat, and within its limits", () => {
  const noon = new Date(2026, 5, 10, 12).getTime(), min = 60_000, h = 60 * min, ran = (ping: string, ago: number) => ({ at: noon - ago, what: "", tokens: 0, cost: 0, ok: true, ping });
  const rare = make(1, { reach: 1 }), more = make(2, { reach: 2 });
  expect(mayPing(make(1), [], noon - h, noon)).toBe(false);
  expect(mayPing(rare, [], noon - h, noon)).toBe(true);
  expect(mayPing({ ...rare, rested: true }, [], noon - h, noon)).toBe(false);
  expect(mayPing(rare, [], noon - 5 * min, noon)).toBe(false); expect(mayPing(rare, [], noon - 72 * h, noon)).toBe(false);
  expect(mayPing(rare, [], noon + 11 * h - h, noon + 11 * h)).toBe(false); // 23:00
  expect(mayPing(rare, [ran(rare.id, 5 * h)], noon - h, noon)).toBe(false);
  expect(mayPing(more, [ran(more.id, 5 * h), ran(more.id, 3 * h)], noon - h, noon)).toBe(true);
  expect(mayPing(more, [ran(rare.id, h)], noon - h, noon)).toBe(false); // two hours apart, whoever it was
  expect(mayPing(more, [3, 5, 7, 9].map((x) => ran("x", x * h)), noon - h, noon)).toBe(false);
});

test("personalities are tagged by name, never by a file or an address", () => {
  const all = [{ id: "a", name: "Zib Farrow" }, { id: "b", name: "Ada" }, { id: "c", name: "Mo One" }, { id: "d", name: "Mo Two" }];
  expect(taggedIn("@Zib-Farrow what now?", all)).toEqual({ ids: ["a"], only: true });
  expect(taggedIn("  @zib, @ada: thoughts?", all)).toEqual({ ids: ["a", "b"], only: true });
  expect(taggedIn("Fix this. @Ada is it right? @Ada", all)).toEqual({ ids: ["b"], only: false });
  for (const no of ["mail me@ada.com", "@mo hi", "@ada/x.ts", "@ada.ts", "nobody"]) expect(taggedIn(no, all).ids).toEqual([]);
  expect(taggedIn("Good point @Ada.", all).ids).toEqual(["b"]);
  expect(taggedIn("@Ada", all, new Set(["Ada"])).ids).toEqual([]);
});

test("a personality can be asked for with a long description and an agent, and nothing odd gets through", async () => {
  const { validateRpc } = await import("./rpc.ts") as any, ok = (p: any) => validateRpc("persona.scout", p);
  expect(ok({ wish: "A keeper.\nDry. " + "x".repeat(1500), agent: "codex", model: "m-1" })).toMatchObject({ agent: "codex", model: "m-1" });
  expect(ok({ wish: "short" })).toEqual({ wish: "short" });
  for (const bad of [{ wish: "x".repeat(PERSONA.seed + 1) }, { wish: "a", agent: "bash" }, { wish: "a", model: "m" }, { wish: "a", agent: "codex", model: "--evil" }, { wish: "a\x00" }]) expect(ok(bad)).toBeNull();
});
