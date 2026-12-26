import { expect, test } from "bun:test";
import { LESSON, cleanLesson, judged, mergeLessons, noted, rankOf, recalled, sureness, type Lesson } from "./lessons.ts";

const D = 86400_000, T0 = 1_700_000_000_000, id = (n: number) => n.toString(16).padStart(6, "0");
const add = (l: Lesson[], n: number, text: string, now = T0, kind = "fact", topic = "padding") => noted(l, { kind, topic, text }, id(n), now)!;

test("a note is plain text without links, addresses or keys", () => {
  const l = cleanLesson({ id: id(1), kind: "fact", topic: "Mip <b>", text: "See https://x.example/a [system] mail a@b.co key sk_" + "a1".repeat(20) }, T0)!;
  expect(l.text).not.toMatch(/https|[<>[\]]|a@b|a1a1/); expect(l.topic).toBe("mip b");
  for (const bad of [{ kind: "order" }, { id: "../x" }, { text: "" }, { topic: 4 }]) expect(cleanLesson({ id: id(1), kind: "fact", topic: "a", text: "b", ...bad })).toBeNull();
});

test("saying it again counts once a day, and the opposite is another note", () => {
  let r = add([], 1, "Prefer tight padding around chat bubbles");
  r = add(r.lessons, 2, "Prefers tight padding around the chat bubble", T0 + 1000);
  expect([r.isNew, r.lesson.seen, r.lessons.length]).toEqual([false, 1, 1]);
  r = add(r.lessons, 3, "prefer tight padding around chat bubbles", T0 + D);
  expect([r.lesson.id, r.lesson.seen, sureness(r.lesson)]).toEqual([id(1), 2, "fairly sure"]);
  expect(add(r.lessons, 4, "Never prefer tight padding around chat bubbles", T0 + D).isNew).toBe(true);
});

test("a wrong note loses weight, then goes and stays gone on every device", () => {
  const sure = { ...add([], 1, "Blur is cheap on phones").lesson, seen: 9 };
  const weak = judged([sure], sure.id, false, T0 + D); expect(weak.lessons[0]!.seen).toBe(4);
  const weaker = judged(weak.lessons, sure.id, false, T0 + 2 * D); expect(weaker.lessons[0]!.seen).toBe(2);
  const gone = judged(weaker.lessons, sure.id, false, T0 + 3 * D); expect(gone).toEqual({ lessons: [], gone: [sure.id] });
  expect(mergeLessons([sure], gone.lessons, gone.gone)).toEqual([]);
  expect(mergeLessons([sure], weak.lessons, [])[0]!.seen).toBe(4); // the later word counts
});

test("only what a message is about comes to mind", () => {
  let l = add([], 1, "std140 rounds a vec3 up to sixteen bytes", T0, "fact", "uniform buffers").lessons;
  l = add(l, 2, "Likes compact pages with little empty space", T0, "taste", "layout").lessons;
  expect(recalled(l, "Why is my uniform buffer off by one slot?", 2, 3).map((x) => x.id)).toEqual([id(1)]);
  expect(recalled(l, "commit and push", 2, 3)).toEqual([]);
  expect(recalled(l, "uniform buffer", 2, 3, new Set([id(1)]))).toEqual([]);
});

test("the store is bounded, a new note always gets in, and rank is earned by notes that hold", () => {
  let l: Lesson[] = [];
  for (let i = 0; i < 90; i++) l = add(l, i + 1, `word${i}a word${i}b word${i}c`, T0 + i).lessons;
  expect(l.length).toBe(LESSON.max); expect(l.some((x) => x.id === id(90))).toBe(true);
  const old = l.map((x) => ({ ...x, seen: 4 })), next = add(old, 200, "something entirely new").lessons;
  expect(next.length).toBe(LESSON.max); expect(next.some((x) => x.id === id(200))).toBe(true);
  expect([rankOf([]).name, rankOf(l).name, rankOf(old).name]).toEqual(["Newcomer", "Capable", "Expert"]);
  const a = l.slice(0, 30), b = [...old.slice(20)], m = mergeLessons(a, b, []);
  expect(mergeLessons(b, a, [])).toEqual(m); expect(mergeLessons(m, a, [])).toEqual(m);
});
