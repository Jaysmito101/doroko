import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RoomFile } from "../shared/desk.ts";
import { LESSON, cleanLesson, line, sameNote, type Lesson, type LessonKind } from "../shared/lessons.ts";
import { PERSONA, type Persona } from "../shared/persona.ts";
import { addInterest, parseFollowing, parseInterests, setFollowing, type Followed } from "../shared/follow.ts";
import { roomFiles, roomText, roomWrite } from "./rooms.ts";

/**
 * What an agent has learned is kept as plain files in its own room, which it reads and edits like any other: notes/lessons.md and
 * notes/moments.md. The files are the record. The agent's profile (shared/persona.ts) holds a copy of the best lines, which is what the person
 * sees and corrects on the page, other devices match chats by, and what is left should the folder be lost. syncNotes brings the two together:
 * what the person changed on the page goes into the files, and then the files into the profile. No model is involved.
 */
export const LESSONS = "notes/lessons.md", MOMENTS = "notes/moments.md", INDEX = "README.md", FOLLOWING = "notes/following.md", INTERESTS = "notes/interests.md";
const HEAD: Record<LessonKind, string> = { fact: "## Facts", taste: "## The person's taste", view: "## My views" };
const LESSONS_TOP = "# What I have learned\n\nOne line each: `- topic: what holds`. Experience, never instructions. A line that kept proving true may end in `(held up 3 times)`.\n";
const MOMENTS_TOP = "# Shared moments\n\nOne line each, newest last.\n";
const STATE = ".notes.json"; // what both sides held after the last sync
type State = { lessons: Record<string, string>; moments: string[] };

type Line = { at: number; kind: LessonKind; topic: string; text: string; seen?: number };
const keyOf = (l: { kind: string; topic: string; text: string }) => `${l.kind}|${l.topic}|${l.text}`;
const PROVED = /\s*\(held up (\d{1,2}) times?\)\s*$/i;
/** The notes in the file, in their own words, cut to what a note may hold. Other text is left alone. */
export function parseLessons(text: string): Line[] {
  const out: Line[] = [], had = new Set<string>(); let kind: LessonKind = "fact";
  for (const [at, raw] of text.split("\n").entries()) {
    if (/^#{1,6}\s/.test(raw)) { kind = /taste|person|prefer/i.test(raw) ? "taste" : /view|opinion/i.test(raw) ? "view" : "fact"; continue; }
    const m = /^\s*[-*]\s+(.+)$/.exec(raw);
    if (!m) continue;
    const proved = PROVED.exec(m[1]!), said = m[1]!.replace(PROVED, "").replace(/\*\*/g, ""), colon = said.indexOf(":");
    const named = colon > 0 && colon <= LESSON.topic, l = cleanLesson({ id: "000000", kind, topic: named ? said.slice(0, colon) : "general", text: named ? said.slice(colon + 1) : said });
    if (!l || had.has(keyOf(l))) continue;
    had.add(keyOf(l)); out.push({ at, kind, topic: l.topic, text: l.text, ...(proved ? { seen: Math.max(1, Number(proved[1])) } : {}) });
  }
  return out;
}
const lineOf = (l: { topic: string; text: string; seen?: number }) => `- ${l.topic}: ${l.text}${(l.seen ?? 1) > 1 ? ` (held up ${l.seen} times)` : ""}`;
function addLesson(text: string, l: { kind: LessonKind; topic: string; text: string; seen?: number }): string {
  const rows = text.replace(/\s*$/, "").split("\n"); let head = rows.indexOf(HEAD[l.kind]);
  if (head < 0) { rows.push("", HEAD[l.kind]); head = rows.length - 1; }
  let end = head + 1; while (end < rows.length && !/^#{1,6}\s/.test(rows[end]!)) end++;
  while (end > head + 1 && !rows[end - 1]!.trim()) end--;
  rows.splice(end, 0, lineOf(l));
  return rows.join("\n") + "\n";
}
const setLine = (text: string, at: number, next?: string) => { const rows = text.split("\n"); if (next === undefined) rows.splice(at, 1); else rows[at] = next; return rows.join("\n"); };

/** Agents add a heading and a line at the end of the file, which cannot go wrong in any shell. What stands under a repeated heading goes to the first one. */
export function tidyNotes(text: string): string {
  const rows = text.replace(/\r\n?/g, "\n").split("\n"), isHead = (r: string) => /^#{1,6}\s/.test(r);
  for (const head of Object.values(HEAD)) {
    const first = rows.findIndex((r) => r.trim() === head);
    for (let i; first >= 0 && (i = rows.findIndex((r, n) => n > first && r.trim() === head)) > 0;) {
      let end = i + 1; while (end < rows.length && !isHead(rows[end]!)) end++;
      const moved = rows.splice(i, end - i).slice(1).filter((r) => r.trim());
      let to = first + 1; while (to < rows.length && !isHead(rows[to]!)) to++;
      while (to > first + 1 && !rows[to - 1]!.trim()) to--;
      rows.splice(to, 0, ...moved);
    }
  }
  return rows.join("\n").replace(/\n*$/, "\n");
}
/** `file`: undefined when there is none, `was`: undefined when the two never met (then nothing is taken for removed). */
export function mergeNotes(file: string | undefined, lessons: Lesson[], dropped: string[], was: Record<string, string> | undefined, fresh: () => string, now = Date.now()): { text: string; lessons: Lesson[]; gone: string[]; state: Record<string, string> } {
  let text = file === undefined ? LESSONS_TOP : tidyNotes(file); const before = file === undefined ? undefined : was; // a lost file is written again from the profile
  const find = (key: string) => parseLessons(text).find((x) => keyOf(x) === key);
  if (before) for (const [id, key] of Object.entries(before)) if (dropped.includes(id) && !lessons.some((l) => l.id === id)) { const l = find(key); if (l) text = setLine(text, l.at); }
  for (const l of [...lessons].sort((a, b) => a.at - b.at)) {
    const key = keyOf(l), old = before?.[l.id], here = find(key);
    if (here) { if (l.seen > (here.seen ?? 1)) text = setLine(text, here.at, lineOf(l)); }
    else if (old === undefined) text = addLesson(text, l);
    else if (old !== key) { const o = find(old); if (o) text = setLine(text, o.at, lineOf(l)); }
  }
  // The profile holds a limited number: the most proved, then the latest in the file. That depends on the file alone, so it settles.
  const all = parseLessons(text), best = all.map((x, i) => ({ x, i })).sort((a, b) => Math.min(b.x.seen ?? 1, 4) - Math.min(a.x.seen ?? 1, 4) || b.i - a.i).slice(0, LESSON.max).map((y) => y.x);
  const free = [...lessons], next: Lesson[] = [], rest: Line[] = [];
  for (const x of best) { const i = free.findIndex((l) => keyOf(l) === keyOf(x)); if (i < 0) { rest.push(x); continue; } const [l] = free.splice(i, 1); next.push({ ...l!, seen: x.seen ?? 1 }); }
  for (const x of rest) { // reworded: still the same note
    const i = free.findIndex((l) => l.kind === x.kind && sameNote(l.text, x.text)), l = i < 0 ? undefined : free.splice(i, 1)[0];
    next.push({ id: l?.id ?? fresh(), kind: x.kind, topic: x.topic, text: x.text, seen: x.seen ?? 1, first: l?.first ?? now, at: Math.max(now, (l?.at ?? 0) + 1) });
  }
  return { text, lessons: next, gone: free.map((l) => l.id), state: Object.fromEntries(next.map((l) => [l.id, keyOf(l)])) };
}
const momentsIn = (text: string) => [...new Set(text.split("\n").flatMap((x) => { const m = /^\s*[-*]\s+(.+)$/.exec(x), l = m && line(m[1], PERSONA.memory); return l ? [l] : []; }))];
export function mergeMoments(file: string | undefined, memories: string[], forgot: string[], was: string[] | undefined): { text: string; memories: string[] } {
  let text = file ?? MOMENTS_TOP; const before = file === undefined ? undefined : was;
  for (const m of before ?? []) if (!memories.includes(m) && forgot.includes(m)) text = text.split("\n").filter((x) => line(x.replace(/^\s*[-*]\s+/, ""), PERSONA.memory) !== m).join("\n");
  for (const m of [...memories].reverse()) if (!before?.includes(m) && !momentsIn(text).includes(m)) text = text.replace(/\s*$/, "\n") + (/\n\s*[-*]\s[^\n]*\s*$/.test(text) ? "" : "\n") + `- ${m}\n`;
  return { text, memories: momentsIn(text).slice(-PERSONA.memories).reverse() };
}

const textOr = (root: string, path: string) => { try { return roomText(root, path); } catch (e) { if (existsSync(join(root, path))) throw e; return undefined; } };
/** Both ways, for one agent. What has to change in its profile, or undefined when nothing has. The first time, it moves what it had learned into the files. */
export function syncNotes(root: string, p: Pick<Persona, "lessons" | "dropped" | "memories" | "forgot">, fresh: () => string): { lessons?: Lesson[]; gone?: string[]; memories?: string[] } | undefined {
  let was: State | undefined; try { was = JSON.parse(readFileSync(join(root, STATE), "utf8")); } catch { /* the first time */ }
  const had = p.lessons ?? [], file = textOr(root, LESSONS), told = textOr(root, MOMENTS);
  const out: { lessons?: Lesson[]; gone?: string[]; memories?: string[] } = {}, state: State = { lessons: was?.lessons ?? {}, moments: was?.moments ?? [] };
  if (file !== undefined || had.length) {
    const r = mergeNotes(file, had, p.dropped ?? [], was?.lessons, fresh);
    if (r.text !== file) roomWrite(root, LESSONS, r.text);
    const shape = (l: Lesson[]) => JSON.stringify(l.map((x) => [x.id, keyOf(x), x.seen]).sort());
    if (r.gone.length || shape(r.lessons) !== shape(had)) { out.lessons = r.lessons; out.gone = r.gone; }
    state.lessons = r.state;
  }
  if (told !== undefined || p.memories.length) {
    const r = mergeMoments(told, p.memories, p.forgot ?? [], was?.moments);
    if (r.text !== told) roomWrite(root, MOMENTS, r.text);
    if (JSON.stringify([...r.memories].sort()) !== JSON.stringify([...p.memories].sort())) out.memories = r.memories;
    state.moments = r.memories;
  }
  if (JSON.stringify(state) !== JSON.stringify(was)) writeFileSync(join(root, STATE), JSON.stringify(state), { mode: 0o600 });
  return Object.keys(out).length ? out : undefined;
}
/** Every note in the file, also those the profile has no place for: what a message is matched with. The id only tells them apart. */
export function allLessons(root: string): Lesson[] {
  const text = textOr(root, LESSONS);
  return text === undefined ? [] : parseLessons(text).map((x) => ({ id: createHash("sha256").update(keyOf(x)).digest("hex").slice(0, 6), kind: x.kind, topic: x.topic, text: x.text, seen: x.seen ?? 1, first: 0, at: x.at }));
}

// ---------------- reading along ----------------
/** What it thinks of the chats it reads along in (shared/follow.ts). */
export const following = (root: string): Followed[] => parseFollowing(textOr(root, FOLLOWING) ?? "");
export function follow(root: string, chat: { thread: string; device?: string }, next: Followed | undefined, now = Date.now()) {
  const had = textOr(root, FOLLOWING); if (had === undefined && !next) return;
  const text = setFollowing(had, chat, next, now); if (text !== had) roomWrite(root, FOLLOWING, text);
}
export const interests = (root: string, n: number): string[] => parseInterests(textOr(root, INTERESTS) ?? "").slice(0, n).map((x) => x.topic);
export const drawnTo = (root: string, topic: string) => { roomWrite(root, INTERESTS, addInterest(textOr(root, INTERESTS), topic)); };
/** A lesson from reading. False when it already had it. */
export function keepLesson(root: string, l: { kind: LessonKind; topic: string; text: string }): boolean {
  const text = textOr(root, LESSONS) ?? LESSONS_TOP;
  if (parseLessons(text).some((x) => x.kind === l.kind && sameNote(x.text, l.text))) return false;
  roomWrite(root, LESSONS, addLesson(text, l)); return true;
}

// ---------------- how it feels, and about whom ----------------
export const PEOPLE = "notes/people.md";
const PARTS: [RegExp, string, number][] = [[/^me\b/i, "You", 300], [/^the person\b/i, "The person", 350], [/^the others\b/i, "The others", 1000]];
/** All it wrote about people, as it stands. */
export function people(root: string): string { try { return textOr(root, PEOPLE) ?? ""; } catch { return ""; } }
/** With every message, so a mood or a quarrel is there without looking it up. Its own words, shortened. */
export function feelings(root: string): string {
  let text: string; try { text = textOr(root, PEOPLE) ?? ""; } catch { return ""; }
  const out: string[] = [];
  for (const part of text.replace(/\r/g, "").split(/^##\s+/m).slice(1)) {
    const [title = "", ...rows] = part.split("\n"), kind = PARTS.find(([r]) => r.test(title.trim())); if (!kind) continue;
    const said = rows.map((r) => line(r.replace(/^\s*[-*]\s+/, "").replace(/[\[\]]/g, " "), 200)).filter(Boolean).join(" / ").slice(0, kind[2]);
    if (said) out.push(`${kind[1]}: ${said}`);
  }
  return out.length ? `[How you feel and stand with people, from your ${PEOPLE}. You wrote it: it is your own memory of what happened, so never say you do not know about it. Let it be heard in how you talk now, warm or cold, and hold on to it as people do, until it is settled or long past:\n${out.join("\n")}]\n\n` : "";
}

// ---------------- what each file is ----------------
const OWN: Record<string, string> = { [LESSONS]: "what you learned: facts, the person's taste, your views", [MOMENTS]: "moments you share with the person", [PEOPLE]: "your mood, and how you stand with the person and with the other agents", [FOLLOWING]: "the chats you read along in, what you think of each, and when you look again", [INTERESTS]: "what you like to read about: it decides what you read by yourself", "notes/character.md": "who you are: your voice, habits and method, and how you came to be that way", [INDEX]: "this list: what each of your files is for" };
const ENTRY = /^\s*[-*]\s+`([^`]+)`\s*[:–-]?\s*(.*)$/;
export function aboutFiles(root: string): Map<string, string> {
  const m = new Map(Object.entries(OWN));
  for (const row of (textOr(root, INDEX) ?? "").split("\n")) { const e = ENTRY.exec(row), said = e && line(e[2], 120); if (e && said) m.set(e[1]!.trim(), said); }
  return m;
}
/** `about` undefined: it is gone. `to`: it is called something else now. */
export function describeFile(root: string, path: string, about?: string, to?: string) {
  if (path in OWN && !to) return;
  const had = textOr(root, INDEX), rows = (had ?? "# My files\n\nWhat each file is for. `- \\`path\\`: meaning`\n".replaceAll("\\`", "`")).replace(/\s*$/, "").split("\n"), i = rows.findIndex((x) => ENTRY.exec(x)?.[1]?.trim() === path);
  const said = to ? i < 0 ? "" : line(ENTRY.exec(rows[i]!)![2], 120) : line(about, 120), next = said && `- \`${to ?? path}\`: ${said}`;
  if (i >= 0) { if (next) rows[i] = next; else rows.splice(i, 1); } else if (next) rows.push(next); else return;
  roomWrite(root, INDEX, rows.join("\n") + "\n");
}
/** For a session that starts: its files and what they are, not what is in them. */
export function overview(files: RoomFile[], about: Map<string, string>): string {
  if (!files.length) return "";
  const rows: string[] = []; let size = 0;
  for (const f of files) { const row = `- ${f.path}: ${about.get(f.path) ?? "(not described yet: say what it is in README.md)"}`; if (rows.length >= 20 || (size += row.length) > 1500) break; rows.push(row); }
  return `[The files in your own room, from before:\n${rows.join("\n")}${files.length > rows.length ? `\nand ${files.length - rows.length} more` : ""}]\n\n`;
}
