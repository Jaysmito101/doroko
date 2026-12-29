import { dayOf } from "./follow.ts";
import { line } from "./lessons.ts";
import { PERSONA, cleanSkill, withPinned, type Persona, type PersonaEvent, type PersonaSkill } from "./persona.ts";

/**
 * Who an agent is, as one text file: basics, voice, habits, its method, and how it came to be that way. The agent edits it as it grows, the person
 * edits it to change the agent. The profile holds the same, since that is what goes into its instructions and to other devices. Basics and
 * which habits are (kept) are the person's alone: an agent's change to those is put back.
 */
export const CHARACTER = "notes/character.md";
const KEPT = /\s*\(kept\)\s*$/i, STRENGTH = ["hint", "clear", "full"] as const;
const TOP = "# My character\n\nWho I am. Profile is what other people and agents see about me. Voice, Habits and Method decide how I think, work and talk. Basics and habits marked (kept) are the person's: they stay. Never a real person's or existing character's name.\n";
type Basics = Pick<Persona, "name" | "work" | "strength" | "hue">;
export type Parts = { field: string; from: string; voice: string; quirks: string[]; skill?: PersonaSkill };
export type CharacterState = { parts: Omit<Parts, "field" | "from"> & Partial<Pick<Parts, "field" | "from">>; diary: number };
export type Who = Basics & Pick<Persona, "field" | "from" | "voice" | "quirks" | "pinned" | "skill" | "history">;
const HEADS = { basics: /^##\s+basics\b/i, profile: /^##\s+profile\b/i, voice: /^##\s+voice\b/i, quirks: /^##\s+habits\b/i, skill: /^##\s+method\b/i, diary: /^##\s+how i\b/i } as const;
type Part = keyof typeof HEADS;

/** The lines of one section, with its heading: [from, to). */
function section(rows: string[], part: Part): [number, number] | undefined {
  const at = rows.findIndex((r) => HEADS[part].test(r)); if (at < 0) return;
  let end = at + 1; while (end < rows.length && !/^##\s/.test(rows[end]!)) end++;
  return [at, end];
}
const body = (rows: string[], p: Part) => { const s = section(rows, p); return s && rows.slice(s[0] + 1, s[1]); };
const habits = (rows: string[]) => body(rows, "quirks")?.flatMap((r) => { const m = /^\s*[-*]\s+(.+)$/.exec(r), q = m && line(m[1]!.replace(KEPT, ""), PERSONA.quirk); return q ? [{ q, kept: KEPT.test(m![1]!) }] : []; }).slice(0, PERSONA.quirks);
function profile(rows: string[]): Pick<Partial<Parts>, "field" | "from"> {
  const out: Pick<Partial<Parts>, "field" | "from"> = {};
  for (const row of body(rows, "profile") ?? []) {
    const m = /^\s*[-*]\s+(specialty|about)\s*:(.*)$/i.exec(row);
    if (m) out[m[1]!.toLowerCase() === "specialty" ? "field" : "from"] = line(m[2], 80);
  }
  return out;
}
export function parseCharacter(text: string): Partial<Parts> {
  const rows = text.replace(/\r/g, "").split("\n"), voice = line(body(rows, "voice")?.join(" "), PERSONA.voice), quirks = habits(rows)?.map((x) => x.q);
  const how = body(rows, "skill"), title = how && rows[section(rows, "skill")![0]]!.replace(/^##\s+method\W*/i, ""), when = how?.findIndex((r) => /^when:/i.test(r)) ?? -1;
  const skill = how && cleanSkill({ title, when: when >= 0 ? how[when]!.replace(/^when:\s*/i, "") : "", text: how.filter((_, i) => i !== when).join("\n") });
  return { ...profile(rows), ...(voice ? { voice } : {}), ...(quirks ? { quirks } : {}), ...(skill ? { skill } : {}) };
}
function basicsIn(text: string): Partial<Basics> {
  const rows = body(text.replace(/\r/g, "").split("\n"), "basics") ?? [], of = (k: string) => { const r = rows.find((x) => new RegExp(`^\\s*[-*]\\s+${k}\\s*:`, "i").test(x)); return r?.slice(r.indexOf(":") + 1).trim(); };
  const name = line(of("name"), 40), work = of("good at"), s = STRENGTH.indexOf((/[a-z]+/.exec(of("strength")?.toLowerCase() ?? "")?.[0] ?? "") as "hint"), hue = /^\d{1,3}/.exec(of("colou?r") ?? "")?.[0];
  return { ...(name ? { name } : {}), ...(work !== undefined ? { work: [...new Set(work.split(",").map((w) => line(w, 24).toLowerCase()).filter(Boolean))].slice(0, PERSONA.work) } : {}), ...(s >= 0 ? { strength: (s + 1) as 1 | 2 | 3 } : {}), ...(hue && Number(hue) < 360 ? { hue: Number(hue) } : {}) };
}
const written = (p: Parts, part: Part, who: Who): string[] => part === "basics" ? ["## Basics", `- Name: ${who.name}`, `- Good at: ${who.work.join(", ")}`, `- Strength: ${STRENGTH[who.strength - 1]} (hint, clear or full: how strongly the voice comes through)`, `- Colour: ${who.hue} (0 to 359)`, ""]
  : part === "profile" ? ["## Profile", `- Specialty: ${p.field}`, `- About: ${p.from}`, ""]
  : part === "voice" ? ["## Voice", p.voice, ""] : part === "quirks" ? ["## Habits", ...p.quirks.map((q) => `- ${q}${who.pinned?.includes(q) ? " (kept)" : ""}`), ""] : p.skill ? [`## Method: ${p.skill.title}`, ...(p.skill.when ? [`When: ${p.skill.when}`] : []), p.skill.text, ""] : [];
function put(text: string, part: Part, next: string[]): string {
  const rows = text.replace(/\s*$/, "\n").split("\n"), s = section(rows, part);
  if (s) rows.splice(s[0], s[1] - s[0], ...next);
  else if (next.length) { const first = rows.findIndex((r) => /^##\s/.test(r)), before = (part === "basics" ? first >= 0 ? first : undefined : part === "profile" ? section(rows, "basics")?.[1] : section(rows, "diary")?.[0]) ?? rows.length; rows.splice(before, 0, ...(rows[before - 1]?.trim() ? [""] : []), ...next); }
  return rows.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n");
}
const TOLD: Partial<Record<PersonaEvent["what"], string>> = { made: "I began", deeper: "I grew", learned: "I learned", toned: "I toned it down", liked: "They liked how I speak", edited: "Changed" };
export const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Both ways, for what the agent wrote. Where both sides changed the profile wins. `mayEdit`: off while learning is switched off; then only the file follows. */
export function mergeCharacter(file: string | undefined, p: Who, was: CharacterState | undefined, mayEdit: boolean): { text: string; patch?: Partial<Parts>; state: CharacterState } {
  const now: Parts = { field: p.field, from: p.from, voice: p.voice, quirks: p.quirks, ...(p.skill ? { skill: p.skill } : {}) }, pinned = p.pinned ?? [], next: Parts = { ...now }, patch: Partial<Parts> = {};
  let text = (file ?? TOP).replace(/\r/g, ""); const mine = parseCharacter(text), had = file === undefined ? undefined : was?.parts;
  if (!same(body(text.split("\n"), "basics")?.filter((r) => r.trim()), written(now, "basics", p).slice(1, -1))) text = put(text, "basics", written(now, "basics", p));
  for (const k of ["field", "from", "voice", "quirks", "skill"] as const) {
    const edited = mayEdit && had && same(now[k], had[k]) && mine[k] !== undefined && !same(mine[k], had[k]);
    if (edited) { const v = k === "quirks" ? withPinned(p as Persona, mine.quirks!) : mine[k]; if (!same(v, now[k])) Object.assign(patch, { [k]: v }); Object.assign(next, { [k]: v }); }
    const marked = k === "quirks" && !same(habits(text.split("\n"))?.filter((x) => x.kept).map((x) => x.q).sort(), next.quirks.filter((q) => pinned.includes(q)).sort());
    if (k !== "field" && k !== "from" && (!same(mine[k], next[k]) || marked)) text = put(text, k, written(next, k, p));
  }
  if (mine.field !== next.field || mine.from !== next.from) text = put(text, "profile", written(next, "profile", p));
  const told = (h: PersonaEvent) => `- ${dayOf(h.at)}: ${TOLD[h.what]}${h.text ? `: ${h.text}` : ""}`, there = new Set(text.split("\n")); // (the state stays behind when it moves to another device)
  const news = p.history.filter((h) => h.at > (was?.diary ?? 0) && TOLD[h.what] && (h.text || h.what === "liked" || h.what === "toned") && !there.has(told(h))).reverse();
  if (news.length) {
    if (!section(text.split("\n"), "diary")) text = text.replace(/\s*$/, "\n\n## How I became this\n");
    const rows = text.replace(/\s*$/, "").split("\n"), [, end] = section(rows, "diary")!;
    rows.splice(end, 0, ...news.map(told)); text = rows.join("\n") + "\n";
  }
  return { text, ...(Object.keys(patch).length ? { patch } : {}), state: { parts: next, diary: Math.max(was?.diary ?? 0, ...p.history.map((h) => h.at)) } };
}
/** The file as its profile gives it, where there is no folder to read it from. */
export const characterText = (p: Who) => mergeCharacter(undefined, p, undefined, false).text;
/** What the person changed by editing the file. A section they took out is gone; a name and a voice there must be. */
export function characterEdit(p: Who, text: string): Partial<Persona> {
  const rows = text.replace(/\r/g, "").split("\n"), mine = parseCharacter(text), q = habits(rows) ?? [];
  if (!mine.voice) throw new Error("It needs a voice: some words under ## Voice");
  if (body(rows, "basics") && !basicsIn(text).name) throw new Error("It needs a name: - Name: ... under ## Basics");
  if (body(rows, "skill")?.some((r) => r.trim()) && !mine.skill) throw new Error("The method needs a title and a text: ## Method: title");
  const quirks = [...new Set(q.map((x) => x.q))], pinned = q.filter((x) => x.kept).map((x) => x.q);
  const next: Partial<Persona> = { ...basicsIn(text), ...profile(rows), voice: mine.voice, quirks, pinned: pinned.length ? [...new Set(pinned)] : undefined, skill: mine.skill }, out: Partial<Persona> = {};
  for (const k of Object.keys(next) as (keyof Persona)[]) if (!same(next[k], (p as Persona)[k])) Object.assign(out, { [k]: next[k] });
  return out;
}
