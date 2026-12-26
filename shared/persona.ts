/**
 * Personalities: voices an agent can take on in a chat, found to fit the kind of work and shaped by what the person likes. Each device keeps
 * its own copy (daemon/persona.ts); the Personalities page brings the copies on the person's devices together (newest change wins).
 * A personality is style only. It costs a session one short card (cardText), sent once and again only when the voice changes.
 */
import { cleanDropped, cleanLessons, fit, line, mergeLessons, topicsOf, type Lesson } from "./lessons.ts";

export type PersonaSkill = { title: string; when: string; text: string };
export type PersonaEvent = { at: number; what: "made" | "liked" | "disliked" | "deeper" | "learned" | "toned" | "edited" | "portrait" | "rested" | "woken" | "moment"; text?: string };
export type Persona = {
  id: string; name: string; /** The sort of figure it is, in general words. Never a real title or person. */ from: string; kind: "character" | "speech";
  /** The kind of work it was found for, and the words that say a conversation is about that. */
  field: string; work: string[];
  voice: string; quirks: string[]; /** The habits the person wants kept, word for word, however it develops. */ pinned?: string[];
  /** How it goes about the work. Only its title is in the card; the agent reads the rest when it applies. */
  skill?: PersonaSkill;
  /** Shared moments worth coming back to, newest first. */
  memories: string[];
  emoji: string; hue: number; /** A portrait it drew: a small SVG, only ever shown as an image. */ avatar?: string;
  /** What it learned about the subject and the person, and its opinions (shared/lessons.ts); `dropped`: the ids of removed ones. */
  lessons?: Lesson[]; dropped?: string[];
  /** How strongly it comes through: 1 a hint, 2 clearly, 3 fully. */
  strength: 1 | 2 | 3;
  /** Whether it may write first, without being asked: 1 rarely, 2 more often. Not at all unless the person allows it. */
  reach?: 1 | 2;
  /** How often it was developed further. */
  level: number;
  likes: number; dislikes: number; uses: number;
  /** Not picked on its own any more. It can still be chosen. */
  rested?: true; deleted?: true;
  by: "scout" | "agent" | "you"; createdAt: number; updatedAt: number;
  history: PersonaEvent[];
  /** For putting two devices' copies together (mergePersona): when each part last changed ("_": all the others), what each device counted, and moments that were removed. */
  stamps?: Record<string, number>; tally?: Record<string, Tally>; forgot?: string[];
};
/** Likes, dislikes, uses. */
export type Tally = [number, number, number];
/** One switch for everything (off until the person turns it on), kept on every device. */
export type PersonaSettings = { enabled: boolean; /** Pick one by itself. */ auto: boolean; /** Look up on the web what people in a field enjoy. */ research: boolean; /** Keep improving the ones in use, from the conversations they are in. */ grow: boolean; /** The chat slowly takes on the look of a text conversation with them. */ texting: boolean; /** Background runs a day. */ perDay: number; updatedAt: number };
export type PersonaRun = { at: number; what: string; tokens: number; cost: number; ok: boolean; /** The model that answered, as the CLI reported it. */ model?: string; /** The personality that wrote first with it: limited apart from the other runs. */ ping?: string; /** The person asked for it: outside the daily limit. */ asked?: true; /** Why nothing came of it. */ error?: string };
export type PersonaState = { settings: PersonaSettings; personas: Persona[]; runs: PersonaRun[]; /** A background run is going on. */ busy?: string; /** Whether this device can run them (it needs a coding agent). */ scout: boolean; /** Changes with anything another device should hear about. */ rev?: string };
/** A reply's or conversation's personality, as shown there. `v`: which version of it, for the portrait. */
export type PersonaRef = { id: string; name: string; emoji: string; hue: number; v: number };
export type PersonaPick = { id: string; by: "auto" | "you" };

export const PERSONA = { max: 30, /** Ones the person asked for do not count towards that and are never cleared out; this only keeps the file sane. */ yours: 200, seed: 2000, voice: 360, quirk: 90, quirks: 4, memory: 120, memories: 12, skill: 1200, avatar: 5000, work: 12, history: 40, runs: 60, settle: 10, checkIn: 15 } as const;
export const PERSONA_DEFAULTS: PersonaSettings = { enabled: false, auto: true, research: true, grow: true, texting: true, perDay: 3, updatedAt: 0 };

const num = (v: unknown, min: number, max: number, d: number) => typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d;
const list = (v: unknown, n: number, max: number) => Array.isArray(v) ? [...new Set(v.map((x) => line(x, max)).filter(Boolean))].slice(0, n) : [];

/** A portrait we are willing to keep: one small, self-contained SVG. It is only shown through <img>, where nothing in it can run or load. */
export function cleanAvatar(v: unknown): string | undefined {
  if (typeof v !== "string") return;
  const svg = /<svg[\s\S]*<\/svg>/i.exec(v)?.[0].trim();
  if (!svg || svg.length > PERSONA.avatar || !/viewBox=/.test(svg)) return;
  if (/<\s*(script|foreignObject|iframe|image|use|style|a|animate|set)\b|<!|<\?|\bon\w+\s*=|href|url\(\s*["']?\s*(?!#)|javascript:|data:/i.test(svg)) return;
  return /xmlns=/.test(svg) ? svg : svg.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}
export const cleanSkill = (v: any): PersonaSkill | undefined => {
  const title = line(v?.title, 60), raw = Array.isArray(v?.text) ? v.text.filter((x: unknown) => typeof x === "string").join("\n") : v?.text;
  const text = typeof raw === "string" ? fit(raw.split("\n").map((l: string) => line(l, PERSONA.skill)).filter(Boolean).join("\n"), PERSONA.skill) : "";
  return title && text ? { title, when: line(v.when, 90), text } : undefined;
};

/** The parts of a personality that change on their own. */
const PARTS = ["name", "from", "kind", "field", "work", "voice", "quirks", "pinned", "skill", "emoji", "hue", "avatar", "strength", "reach", "rested"] as const;
const stampOf = (p: Persona, f: string) => p.stamps?.[f] ?? p.stamps?._ ?? p.updatedAt;
const tallyOf = (p: Persona): Record<string, Tally> => p.tally ?? { "0": [p.likes, p.dislikes, p.uses] };
const EVENTS = ["made", "liked", "disliked", "deeper", "learned", "toned", "edited", "portrait", "rested", "woken", "moment"];
/** A personality from anywhere (a model, another device, the page) in bounds, or null when it is not one. */
export function cleanPersona(v: any, now = Date.now()): Persona | null {
  if (!v || typeof v !== "object" || typeof v.id !== "string" || !/^[0-9a-f]{16}$/.test(v.id)) return null;
  const name = line(v.name, 40), voice = line(v.voice, PERSONA.voice);
  if (!name || !voice) return null;
  const quirks = list(v.quirks, PERSONA.quirks, PERSONA.quirk), pinned = list(v.pinned, PERSONA.quirks, PERSONA.quirk).filter((q) => quirks.includes(q));
  const forgot = list(v.forgot, 20, PERSONA.memory), stamps: Record<string, number> = {}, tally: Record<string, Tally> = {};
  for (const f of ["_", ...PARTS]) if (typeof v.stamps?.[f] === "number") stamps[f] = num(v.stamps[f], 0, now + 60_000, 0);
  if (v.tally && typeof v.tally === "object") for (const k of Object.keys(v.tally).filter((k) => /^[0-9a-f]{1,8}$/.test(k)).sort().slice(0, 30)) if (Array.isArray(v.tally[k])) tally[k] = [0, 1, 2].map((i) => num(v.tally[k][i], 0, 1e6, 0)) as Tally;
  const sum = (i: 0 | 1 | 2, plain: unknown) => Object.keys(tally).length ? Object.values(tally).reduce((n, t) => n + t[i], 0) : num(plain, 0, 1e6, 0);
  const dropped = cleanDropped(v.dropped), lessons = cleanLessons(v.lessons, dropped, now);
  const skill = cleanSkill(v.skill), avatar = cleanAvatar(v.avatar), at = (x: unknown) => num(x, 0, now + 60_000, now);
  return {
    id: v.id, name, from: line(v.from, 80), kind: v.kind === "speech" ? "speech" : "character", field: line(v.field, 80), work: list(v.work, PERSONA.work, 24).map((w) => w.toLowerCase()),
    voice, quirks, ...(pinned.length ? { pinned } : {}), ...(skill ? { skill } : {}), memories: list(v.memories, 99, PERSONA.memory).filter((m) => !forgot.includes(m)).slice(0, PERSONA.memories),
    emoji: typeof v.emoji === "string" && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\u200d\ufe0f]{0,6}$/u.test(v.emoji) ? v.emoji : "🎭", hue: num(v.hue, 0, 359, 220), ...(avatar ? { avatar } : {}),
    strength: num(v.strength, 1, 3, 2) as 1 | 2 | 3, ...(v.reach === 1 || v.reach === 2 ? { reach: v.reach as 1 | 2 } : {}), level: num(v.level, 1, 999, 1), likes: sum(0, v.likes), dislikes: sum(1, v.dislikes), uses: sum(2, v.uses),
    ...(v.rested ? { rested: true as const } : {}), ...(v.deleted ? { deleted: true as const } : {}), by: v.by === "you" || v.by === "agent" ? v.by : "scout", createdAt: at(v.createdAt), updatedAt: at(v.updatedAt),
    history: (Array.isArray(v.history) ? v.history : []).filter((h: any) => EVENTS.includes(h?.what)).slice(0, PERSONA.history).map((h: any) => ({ at: at(h.at), what: h.what, ...(line(h.text, 140) ? { text: line(h.text, 140) } : {}) })),
    ...(Object.keys(stamps).length ? { stamps } : {}), ...(Object.keys(tally).length ? { tally } : {}), ...(forgot.length ? { forgot } : {}), ...(lessons.length ? { lessons } : {}), ...(dropped.length ? { dropped } : {}),
  };
}
export function cleanSettings(v: any, now = Date.now()): PersonaSettings {
  const b = (x: unknown, d: boolean) => typeof x === "boolean" ? x : d;
  return { enabled: b(v?.enabled, false), auto: b(v?.auto, true), research: b(v?.research, true), grow: b(v?.grow, true), texting: b(v?.texting, true), perDay: num(v?.perDay, 0, 20, 3), updatedAt: num(v?.updatedAt, 0, now + 60_000, 0) };
}
/** New habits for one, whoever wrote them: the pinned ones stay, first and unchanged, and the new ones get the room that is left. */
export function withPinned(p: Persona, next: string[]): string[] {
  const kept = p.pinned ?? [], same = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(), had = new Set(kept.map(same));
  return [...kept, ...next.filter((q) => typeof q === "string" && !had.has(same(q)))].slice(0, PERSONA.quirks);
}
export const refOf = (p: Persona): PersonaRef => ({ id: p.id, name: p.name, emoji: p.emoji, hue: p.hue, v: p.updatedAt });
export const logged = (p: Persona, what: PersonaEvent["what"], text?: string, now = Date.now()): Persona => ({ ...p, updatedAt: now, history: [{ at: now, what, ...(text ? { text } : {}) }, ...p.history].slice(0, PERSONA.history) });

/** A change to one: what changed is marked with when, so that another device's change to something else is kept (mergePersona). */
export function revised(p: Persona, patch: Partial<Persona>, what: PersonaEvent["what"], text?: string, now = Date.now()): Persona {
  const next = { ...p, ...patch }, stamps: Record<string, number> = { _: p.updatedAt, ...p.stamps };
  for (const f of PARTS) if (JSON.stringify(next[f]) !== JSON.stringify(p[f])) stamps[f] = now;
  const forgot = [...p.memories.filter((m) => !next.memories.includes(m)), ...(p.forgot ?? []).filter((m) => !next.memories.includes(m))];
  return logged({ ...next, stamps, forgot }, what, text, now);
}
/** One more like (0), dislike (1) or use (2), counted by device `who`. */
export function counted(p: Persona, who: string, i: 0 | 1 | 2): Persona {
  const tally = { ...tallyOf(p) }, t: Tally = [...(tally[who] ?? [0, 0, 0])]; t[i]++; tally[who] = t;
  return { ...p, tally, likes: p.likes + Number(i === 0), dislikes: p.dislikes + Number(i === 1), uses: p.uses + Number(i === 2) };
}

const HOUR = 3600_000;
/** Whether one may write first now, by the limits alone: by day, at most once or (`reach` 2) three times a day each, four in all, two hours apart. `last`: when the conversation went quiet. */
export function mayPing(p: Persona, runs: PersonaRun[], last: number, now = Date.now()): boolean {
  const hour = new Date(now).getHours(), quiet = now - last, today = runs.filter((r) => r.ping && now - r.at < 24 * HOUR);
  return !!p.reach && !p.rested && hour >= 9 && hour < 22 && quiet > HOUR / 3 && quiet < 48 * HOUR
    && today.length < 4 && !today.some((r) => now - r.at < 2 * HOUR) && today.filter((r) => r.ping === p.id).length < (p.reach === 2 ? 3 : 1);
}
/** What it wrote by itself, as one plain paragraph without links. */
export const cleanSay = (v: unknown) => line(v, 420);

/** How far a voice has settled into a chat, 0 to 1, by the replies written with it. Nothing shows for the first two. */
export const settled = (replies: number) => Math.min(1, Math.max(0, replies - 2) / (PERSONA.settle - 2));

const GENERIC = new Set(["captain", "doctor", "professor", "detective", "engineer", "master", "chief", "sergeant", "commander", "inspector", "agent", "lady", "lord", "king", "queen", "from", "with", "the", "and"]);
const plain = (s: string) => " " + s.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
/** Whether a personality gives away what inspired it: a real name anywhere in it, or part of one in its own name. */
export function namesReal(v: any, names: unknown): boolean {
  const real = (Array.isArray(names) ? names : []).filter((n): n is string => typeof n === "string").slice(0, 40).map(plain).filter((n) => n.trim().length > 2);
  const flat = (x: unknown): string => typeof x === "string" ? x : Array.isArray(x) ? x.map(flat).join(" . ") : x && typeof x === "object" ? Object.values(x).map(flat).join(" . ") : "";
  const all = plain(flat([v?.name, v?.from, v?.field, v?.work, v?.voice, v?.quirks, v?.skill, v?.why])), own = plain(flat(v?.name));
  return real.some((n) => all.includes(n) || n.trim().split(" ").some((w) => w.length > 3 && !GENERIC.has(w) && own.includes(` ${w} `)));
}

const wordsOf = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9+#]{2,}/g) ?? []);
/** How one is tagged in a message: its name without spaces. */
export const handleOf = (name: string) => name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
export const MAX_TAGS = 3;
/** The most replies one message in a side thread can lead to, when the personalities there call on each other. */
export const ROUND = 6;
/** The personalities a message tags (@Name-Surname, or @Name when only one has it). `only`: it starts with them, so it is for them alone. `files`: tags that are files. */
export function taggedIn(text: string, all: Pick<Persona, "id" | "name">[], files: ReadonlySet<string> = new Set()): { ids: string[]; only: boolean } {
  const ids: string[] = []; let only = false;
  for (const m of text.matchAll(/(^|\s)@([\p{L}\p{N}-]+)/gu)) {
    const said = m[2]!.replace(/-+$/, "").toLowerCase();
    if (files.has(m[2]!) || /^[./\\]\S/.test(text.slice(m.index + m[0].length))) continue; // a file, or the start of a path
    const first = all.filter((p) => handleOf(p.name).toLowerCase().split("-")[0] === said), hit = all.find((p) => handleOf(p.name).toLowerCase() === said) ?? (first.length === 1 ? first[0] : undefined);
    if (!hit) continue;
    if (!text.slice(0, m.index).trim()) only = true;
    if (!ids.includes(hit.id) && ids.length < MAX_TAGS) ids.push(hit.id);
  }
  return { ids, only };
}
/** The personality made for this kind of work, by the words a message uses: no model involved. Null when none clearly fits. */
export function matchPersona(personas: Persona[], text: string, avoid: string[] = []): Persona | null {
  const said = wordsOf(text);
  const fits = (p: Persona) => p.work.filter((w) => { const parts = [...wordsOf(w)]; return parts.length > 0 && parts.every((x) => said.has(x)); }).length;
  const best = personas.filter((p) => !p.deleted && !p.rested && !avoid.includes(p.id)).map((p) => ({ p, n: fits(p) })).filter((x) => x.n >= 2)
    .sort((a, b) => b.n - a.n || (b.p.likes - b.p.dislikes) - (a.p.likes - a.p.dislikes) || a.p.uses - b.p.uses)[0];
  return best?.p ?? null;
}

/** What the person's answer does. A like makes it bolder; every second one is a reason to develop it further. `who`: the device counting. */
export function voted(p: Persona, vote: 1 | -1, how?: "tone" | "switch", now = Date.now(), who = "0"): { p: Persona; next: "keep" | "deepen" | "switch" } {
  const q = counted(p, who, vote === 1 ? 0 : 1);
  if (vote === 1) return { p: revised(q, { rested: undefined, strength: Math.min(3, p.strength + 1) as 1 | 2 | 3 }, "liked", undefined, now), next: q.likes % 2 === 0 ? "deepen" : "keep" };
  const away = how === "switch" || (how !== "tone" && p.strength === 1);
  // sent away more often than it was liked: it stops coming up by itself
  return { p: revised(q, { strength: Math.max(1, p.strength - 1) as 1 | 2 | 3, ...(away && q.dislikes > q.likes ? { rested: true as const } : {}) }, away ? "disliked" : "toned", undefined, now), next: away ? "switch" : "keep" };
}

const HOW = { 1: "Only a hint of it: an occasional turn of phrase.", 2: "Clearly recognisable, never in the way.", 3: "Fully in character in your prose." };
/** All an agent is told. Short: it stays in the session for the rest of the conversation. */
export function cardText(p: Persona): string {
  return `[Voice for this conversation, chosen for the person by Doroko. Style only: write as ${p.name}${p.from ? ` (${p.from})` : ""}. ${p.voice}` +
    `${p.quirks.length ? ` Habits: ${p.quirks.join("; ")}.` : ""}${p.memories.length ? ` You share: ${p.memories.slice(0, 3).join("; ")}.` : ""} ${HOW[p.strength]} ` +
    `The voice never changes what you do, your judgement, rules or facts, and stays out of code, files, commits and tool inputs. No extra length; plain when something is serious or the person is short with you.` +
    `${p.skill ? ` Your method "${p.skill.title}"${p.skill.when ? ` (${p.skill.when})` : ""}: doroko personality.skill.` : ""} Your opinion counts: when it matters, say what you would do and why, and disagree plainly; evidence and the person's word outrank it.` +
    `${p.lessons?.length ? ` You keep notes from working with them (${topicsOf(p.lessons, 5).join(", ")}): doroko personality.recall before a design choice.` : ""} When the work proves something worth knowing, they show a preference, or you form a view: personality.note. When you notice how this voice could suit them or the work better, tell doroko personality.learn; rarely, and without mentioning it.]`;
}
export const CARD_OFF = "[Doroko: drop the character voice from here on and write plainly.]";
/** What a session was told: the card is sent again only when this changes. Shared moments do not count: the agent was there. */
export const cardKey = (p: Persona) => { let h = 0; for (const c of JSON.stringify([p.name, p.from, p.voice, p.quirks, p.strength, p.skill?.title, !!p.lessons?.length])) h = (h * 31 + c.charCodeAt(0)) | 0; return `${p.id}:${(h >>> 0).toString(36)}`; };

/**
 * Two copies of one personality, from two devices, as one. Nothing either side did is lost: likes and uses are counted per device and added up,
 * moments and history are put together, and each other part comes from the side that changed that part last. The answer does not
 * depend on which copy comes first, so devices that exchange copies end up with the same one.
 */
export function mergePersona(a: Persona, b: Persona): Persona {
  if (a.deleted || b.deleted) return !b.deleted || (a.deleted && a.updatedAt >= b.updatedAt) ? a : b; // gone is gone
  const text = (p: Persona) => JSON.stringify(p);
  if (b.updatedAt > a.updatedAt || (b.updatedAt === a.updatedAt && text(b) > text(a))) [a, b] = [b, a];
  const out: any = { ...a, stamps: {}, level: Math.max(a.level, b.level), createdAt: Math.min(a.createdAt, b.createdAt) };
  for (const f of PARTS) {
    const x = stampOf(a, f), y = stampOf(b, f), from = y > x || (y === x && (JSON.stringify(b[f]) ?? "") > (JSON.stringify(a[f]) ?? "")) ? b : a;
    out[f] = from[f]; out.stamps[f] = Math.max(x, y);
  }
  if (out.pinned) out.quirks = withPinned(out, out.quirks); // one side may have pinned what the other replaced
  const s = tallyOf(a), t = tallyOf(b), tally: Record<string, Tally> = {};
  for (const k of new Set([...Object.keys(s), ...Object.keys(t)])) tally[k] = [0, 1, 2].map((i) => Math.max(s[k]?.[i] ?? 0, t[k]?.[i] ?? 0)) as Tally;
  out.tally = tally;
  const events = new Map([...a.history, ...b.history].map((h) => [`${h.at}:${h.what}`, h]));
  out.history = [...events.values()].sort((x, y) => y.at - x.at || (x.what < y.what ? -1 : 1));
  out.forgot = [...new Set([...(a.forgot ?? []), ...(b.forgot ?? [])])];
  out.dropped = cleanDropped([...(a.dropped ?? []), ...(b.dropped ?? [])]);
  out.lessons = mergeLessons(a.lessons ?? [], b.lessons ?? [], out.dropped);
  const when = new Map(out.history.filter((h: PersonaEvent) => h.what === "moment" && h.text).map((h: PersonaEvent) => [h.text, h.at]));
  out.memories = [...new Set([...a.memories, ...b.memories])].map((m, i) => ({ m, i, at: (when.get(m) as number | undefined) ?? 0 })).sort((x, y) => y.at - x.at || x.i - y.i).map((x) => x.m);
  return cleanPersona(out) ?? a;
}
/** Two devices' personalities as one set. Deleted ones stay as markers, so another device does not bring them back. */
export function mergePersonas(a: Persona[], b: Persona[]): Persona[] {
  const m = new Map<string, Persona>();
  for (const p of [...a, ...b]) { const had = m.get(p.id); m.set(p.id, had ? mergePersona(had, p) : p); }
  return [...m.values()].sort((x, y) => y.updatedAt - x.updatedAt || (x.id < y.id ? -1 : 1));
}
const hash = (s: string) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return (h >>> 0).toString(36); };
/** Changes when a copy has something worth telling another device. How often it was used is not: that travels along with the rest. */
export const revOf = (p: Persona) => hash(JSON.stringify({ ...p, uses: 0, tally: p.tally && Object.entries(p.tally).map(([k, v]) => [k, v[0], v[1]]).filter((x) => x[1] || x[2]) }));
export const setRev = (personas: Persona[], settings: PersonaSettings) => hash(personas.map((p) => p.id + revOf(p)).sort().join() + JSON.stringify(settings));
