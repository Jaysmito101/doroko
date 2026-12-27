/**
 * What a personality has learned (shared/persona.ts): short notes about the subject, how the person likes things, and its own opinions.
 * They cost a conversation almost nothing: a session is told only that they exist, a message brings along the one or two that match its words
 * (no model involved), and the agent looks up more when it needs them. A note counts for more each day it proves true again.
 */
export type LessonKind = "fact" | "taste" | "view";
export type Lesson = { id: string; /** What holds in the subject, how the person likes it, or what it thinks itself. */ kind: LessonKind; topic: string; text: string; /** On how many days it proved true. */ seen: number; first: number; at: number };
export const LESSON = { max: 48, text: 180, topic: 32, dropped: 80, seen: 99, perMessage: 2, perSession: 12 } as const;

/** Cut between words. */
export const fit = (s: string, max: number) => s.length <= max ? s : s.slice(0, max + 1).replace(/\s+\S*$/, "").slice(0, max).replace(/[\s,;:]+$/, "");
/** One plain line. It ends up in an agent's instructions and may come from the web: no links, brackets or markup that could pass for something else. */
export const line = (v: unknown, max: number) => typeof v !== "string" ? "" : fit(v.replace(/https?:\/\/\S+/gi, "").replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/[<>[\]{}`]/g, "").replace(/\s+/g, " ").trim(), max);
/** The same, for what is kept across conversations: addresses and anything that looks like a key are left out too. */
const kept = (v: unknown, max: number) => line(typeof v === "string" ? v.replace(/\S+@\S+\.\w+/g, "…").replace(/[A-Za-z0-9_\-+/=.]{28,}/g, "…") : v, max);

export function cleanLesson(v: any, now = Date.now()): Lesson | null {
  const text = kept(v?.text, LESSON.text), topic = kept(v?.topic, LESSON.topic).toLowerCase();
  if (!text || !topic || typeof v.id !== "string" || !/^[0-9a-f]{6}$/.test(v.id) || !["fact", "taste", "view"].includes(v.kind)) return null;
  const at = (x: unknown) => typeof x === "number" && Number.isFinite(x) ? Math.min(now + 60_000, Math.max(0, Math.round(x))) : now;
  return { id: v.id, kind: v.kind, topic, text, seen: typeof v.seen === "number" && v.seen >= 1 ? Math.min(LESSON.seen, Math.round(v.seen)) : 1, first: at(v.first), at: at(v.at) };
}
/** The ones worth their place: often proved first, then the newest. */
const byWorth = (a: Lesson, b: Lesson) => Math.min(b.seen, 4) - Math.min(a.seen, 4) || b.at - a.at || (a.id < b.id ? -1 : 1);
export function cleanLessons(v: unknown, dropped: string[] = [], now = Date.now()): Lesson[] {
  const m = new Map<string, Lesson>();
  for (const x of Array.isArray(v) ? v.slice(0, 400) : []) { const l = cleanLesson(x, now); if (l && !dropped.includes(l.id) && !m.has(l.id)) m.set(l.id, l); }
  return [...m.values()].sort(byWorth).slice(0, LESSON.max);
}
export const cleanDropped = (v: unknown) => Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && /^[0-9a-f]{6}$/.test(x)))].sort().slice(0, LESSON.dropped) : [];

const COMMON = new Set("about after again also always because been before being both could does doing done each every from have here into just like make more most much need only other over same should some such than that their them then there these they this those using very want what when where which while will with work would your".split(" "));
const wordsOf = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}+#]{3,}/gu) ?? []).filter((w) => !COMMON.has(w)).map((w) => w.length > 4 ? w.replace(/(ing|es|ed|s)$/, "") : w));
const against = (s: string) => /\b(not|no|never|avoid|without|dislikes?|hates?|worse|cannot|\w+n't)\b/i.test(s);
/** Whether two notes say the same: mostly the same words, and both for or both against. */
function same(a: string, b: string) {
  if (against(a) !== against(b)) return false;
  const x = wordsOf(a), y = wordsOf(b), both = [...x].filter((w) => y.has(w)).length;
  return both > 0 && both / (x.size + y.size - both) >= 0.6;
}
export const sameNote = same;
const DAY = 20 * 3600_000;
const again = (l: Lesson, now: number): Lesson => now - l.at < DAY ? l : { ...l, seen: Math.min(LESSON.seen, l.seen + 1), at: now }; // once a day: repeating itself in one sitting proves nothing
/** Add a note, or count it as proved again when it is already there. */
export function noted(list: Lesson[], v: { kind: unknown; topic: unknown; text: unknown }, id: string, now = Date.now()): { lessons: Lesson[]; lesson: Lesson; isNew: boolean } | null {
  const l = cleanLesson({ ...v, id, seen: 1, first: now, at: now }, now);
  if (!l) return null;
  const had = list.find((x) => x.kind === l.kind && same(x.text, l.text));
  if (had) { const next = again(had, now); return { lessons: list.map((x) => x === had ? next : x), lesson: next, isNew: false }; }
  // a new one always gets in: the least worthy makes room
  return { lessons: [l, ...[...list].sort(byWorth).slice(0, LESSON.max - 1)], lesson: l, isNew: true };
}
/** It held up, or it did not: then it counts for less, and goes when little is left. */
export function judged(list: Lesson[], id: string, held: boolean, now = Date.now()): { lessons: Lesson[]; gone: string[] } {
  const l = list.find((x) => x.id === id);
  if (!l) return { lessons: list, gone: [] };
  if (!held && l.seen <= 2) return { lessons: list.filter((x) => x !== l), gone: [id] };
  return { lessons: list.map((x) => x !== l ? x : held ? again(l, now) : { ...l, seen: Math.max(1, Math.min(l.seen, 6) - 2), at: Math.max(now, l.at + 1) }), gone: [] };
}
/** The notes a text is about, best first. `least`: how clear the match has to be (a topic word counts two, another word one). */
export function recalled(list: Lesson[], text: string, n: number, least = 2, skip: ReadonlySet<string> = new Set()): Lesson[] {
  const said = wordsOf(text);
  return list.filter((l) => !skip.has(l.id)).map((l) => {
    const topic = wordsOf(l.topic); let score = 0;
    for (const w of new Set([...topic, ...wordsOf(l.text)])) if (said.has(w)) score += topic.has(w) ? 2 : 1;
    return { l, score };
  }).filter((x) => x.score >= least).sort((a, b) => b.score - a.score || byWorth(a.l, b.l)).slice(0, n).map((x) => x.l);
}
export const sureness = (l: Lesson) => l.seen >= 4 ? "sure" : l.seen >= 2 ? "fairly sure" : "a hunch";
export const LESSON_LABEL: Record<LessonKind, string> = { fact: "Subject", taste: "Your taste", view: "Its opinion" };
const SAID: Record<LessonKind, string> = { fact: "fact", taste: "the person's taste", view: "your opinion" };
export const lessonLine = (l: Lesson) => `${l.id} (${SAID[l.kind]}, ${sureness(l)}) ${l.topic}: ${l.text}`;
/** What it knows most about. */
export function topicsOf(list: Lesson[], n: number): string[] {
  const m = new Map<string, number>();
  for (const l of list) m.set(l.topic, (m.get(l.topic) ?? 0) + Math.min(l.seen, 4));
  return [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n).map((x) => x[0]);
}
const RANKS = [[0, "Newcomer"], [6, "Learning"], [20, "Capable"], [50, "Seasoned"], [90, "Expert"]] as const;
/** How far along it is: earned by notes that keep proving true, not by the number of them. `part`: the way to the next rank, 0 to 1. */
export function rankOf(list: Lesson[]): { name: string; part: number } {
  const points = list.reduce((n, l) => n + Math.min(l.seen, 4), 0), i = RANKS.findLastIndex((r) => points >= r[0]), next = RANKS[i + 1];
  return { name: RANKS[i]![1], part: next ? (points - RANKS[i]![0]) / (next[0] - RANKS[i]![0]) : 1 };
}
/** Two devices' notes as one: each note as it was last touched, except those dropped on either side. */
export function mergeLessons(a: Lesson[], b: Lesson[], dropped: string[]): Lesson[] {
  const m = new Map<string, Lesson>();
  for (const l of [...a, ...b]) { const had = m.get(l.id); if (!had || l.at > had.at || (l.at === had.at && JSON.stringify(l) > JSON.stringify(had))) m.set(l.id, l); }
  return cleanLessons([...m.values()], dropped, Number.MAX_SAFE_INTEGER);
}
