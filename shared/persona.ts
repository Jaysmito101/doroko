/**
 * Personalities: voices an agent can take on in a chat, found to fit the kind of work and shaped by what the person likes. Each device keeps
 * its own copy (daemon/persona.ts); the Personalities page brings the copies on the person's devices together (newest change wins).
 * A personality is style only. It costs a session one short card (cardText), sent once and again only when the voice changes.
 */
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
  /** How strongly it comes through: 1 a hint, 2 clearly, 3 fully. */
  strength: 1 | 2 | 3;
  /** How often it was developed further. */
  level: number;
  likes: number; dislikes: number; uses: number;
  /** Not picked on its own any more. It can still be chosen. */
  rested?: true; deleted?: true;
  by: "scout" | "agent" | "you"; createdAt: number; updatedAt: number;
  history: PersonaEvent[];
};
/** One switch for everything (off until the person turns it on), kept on every device. */
export type PersonaSettings = { enabled: boolean; /** Pick one by itself. */ auto: boolean; /** Look up on the web what people in a field enjoy. */ research: boolean; /** Keep improving the ones in use, from the conversations they are in. */ grow: boolean; /** The chat slowly takes on the look of a text conversation with them. */ texting: boolean; /** Background runs a day. */ perDay: number; updatedAt: number };
export type PersonaRun = { at: number; what: string; tokens: number; cost: number; ok: boolean; /** The model that answered, as the CLI reported it. */ model?: string };
export type PersonaState = { settings: PersonaSettings; personas: Persona[]; runs: PersonaRun[]; /** A background run is going on. */ busy?: string; /** Whether this device can run them (it needs a coding agent). */ scout: boolean };
/** A reply's or conversation's personality, as shown there. `v`: which version of it, for the portrait. */
export type PersonaRef = { id: string; name: string; emoji: string; hue: number; v: number };
export type PersonaPick = { id: string; by: "auto" | "you" };

export const PERSONA = { max: 30, voice: 360, quirk: 90, quirks: 4, memory: 120, memories: 12, skill: 1200, avatar: 5000, work: 12, history: 40, runs: 60, settle: 10, checkIn: 15 } as const;
export const PERSONA_DEFAULTS: PersonaSettings = { enabled: false, auto: true, research: true, grow: true, texting: true, perDay: 3, updatedAt: 0 };

/** One plain line. It ends up in an agent's instructions and may come from the web: no links, brackets or markup that could pass for something else. */
/** Cut between words. */
const fit = (s: string, max: number) => s.length <= max ? s : s.slice(0, max + 1).replace(/\s+\S*$/, "").slice(0, max).replace(/[\s,;:]+$/, "");
const line = (v: unknown, max: number) => typeof v !== "string" ? "" : fit(v.replace(/https?:\/\/\S+/gi, "").replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/[<>[\]{}`]/g, "").replace(/\s+/g, " ").trim(), max);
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

const EVENTS = ["made", "liked", "disliked", "deeper", "learned", "toned", "edited", "portrait", "rested", "woken", "moment"];
/** A personality from anywhere (a model, another device, the page) in bounds, or null when it is not one. */
export function cleanPersona(v: any, now = Date.now()): Persona | null {
  if (!v || typeof v !== "object" || typeof v.id !== "string" || !/^[0-9a-f]{16}$/.test(v.id)) return null;
  const name = line(v.name, 40), voice = line(v.voice, PERSONA.voice);
  if (!name || !voice) return null;
  const quirks = list(v.quirks, PERSONA.quirks, PERSONA.quirk), pinned = list(v.pinned, PERSONA.quirks, PERSONA.quirk).filter((q) => quirks.includes(q));
  const skill = cleanSkill(v.skill), avatar = cleanAvatar(v.avatar), at = (x: unknown) => num(x, 0, now + 60_000, now);
  return {
    id: v.id, name, from: line(v.from, 80), kind: v.kind === "speech" ? "speech" : "character", field: line(v.field, 80), work: list(v.work, PERSONA.work, 24).map((w) => w.toLowerCase()),
    voice, quirks, ...(pinned.length ? { pinned } : {}), ...(skill ? { skill } : {}), memories: list(v.memories, PERSONA.memories, PERSONA.memory),
    emoji: typeof v.emoji === "string" && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\u200d\ufe0f]{0,6}$/u.test(v.emoji) ? v.emoji : "🎭", hue: num(v.hue, 0, 359, 220), ...(avatar ? { avatar } : {}),
    strength: num(v.strength, 1, 3, 2) as 1 | 2 | 3, level: num(v.level, 1, 999, 1), likes: num(v.likes, 0, 1e6, 0), dislikes: num(v.dislikes, 0, 1e6, 0), uses: num(v.uses, 0, 1e6, 0),
    ...(v.rested ? { rested: true as const } : {}), ...(v.deleted ? { deleted: true as const } : {}), by: v.by === "you" || v.by === "agent" ? v.by : "scout", createdAt: at(v.createdAt), updatedAt: at(v.updatedAt),
    history: (Array.isArray(v.history) ? v.history : []).filter((h: any) => EVENTS.includes(h?.what)).slice(0, PERSONA.history).map((h: any) => ({ at: at(h.at), what: h.what, ...(line(h.text, 140) ? { text: line(h.text, 140) } : {}) })),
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
/** The personality made for this kind of work, by the words a message uses: no model involved. Null when none clearly fits. */
export function matchPersona(personas: Persona[], text: string, avoid: string[] = []): Persona | null {
  const said = wordsOf(text);
  const fits = (p: Persona) => p.work.filter((w) => { const parts = [...wordsOf(w)]; return parts.length > 0 && parts.every((x) => said.has(x)); }).length;
  const best = personas.filter((p) => !p.deleted && !p.rested && !avoid.includes(p.id)).map((p) => ({ p, n: fits(p) })).filter((x) => x.n >= 2)
    .sort((a, b) => b.n - a.n || (b.p.likes - b.p.dislikes) - (a.p.likes - a.p.dislikes) || a.p.uses - b.p.uses)[0];
  return best?.p ?? null;
}

/** What the person's answer does. A like makes it bolder; every second one is a reason to develop it further. */
export function voted(p: Persona, vote: 1 | -1, how?: "tone" | "switch", now = Date.now()): { p: Persona; next: "keep" | "deepen" | "switch" } {
  if (vote === 1) {
    const likes = p.likes + 1, { rested: _, ...awake } = p;
    return { p: logged({ ...awake, likes, strength: Math.min(3, p.strength + 1) as 1 | 2 | 3 }, "liked", undefined, now), next: likes % 2 === 0 ? "deepen" : "keep" };
  }
  const away = how === "switch" || (how !== "tone" && p.strength === 1);
  const q = { ...p, dislikes: p.dislikes + 1, strength: Math.max(1, p.strength - 1) as 1 | 2 | 3 };
  // sent away more often than it was liked: it stops coming up by itself
  return { p: logged(away && q.dislikes > q.likes ? { ...q, rested: true } : q, away ? "disliked" : "toned", undefined, now), next: away ? "switch" : "keep" };
}

const HOW = { 1: "Only a hint of it: an occasional turn of phrase.", 2: "Clearly recognisable, never in the way.", 3: "Fully in character in your prose." };
/** All an agent is told. Short: it stays in the session for the rest of the conversation. */
export function cardText(p: Persona): string {
  return `[Voice for this conversation, chosen for the person by Doroko. Style only: write as ${p.name}${p.from ? ` (${p.from})` : ""}. ${p.voice}` +
    `${p.quirks.length ? ` Habits: ${p.quirks.join("; ")}.` : ""}${p.memories.length ? ` You share: ${p.memories.slice(0, 3).join("; ")}.` : ""} ${HOW[p.strength]} ` +
    `It never changes what you do, your judgement, rules or facts, and stays out of code, files, commits and tool inputs. No extra length; plain when something is serious or the person is short with you.` +
    `${p.skill ? ` Your method "${p.skill.title}"${p.skill.when ? ` (${p.skill.when})` : ""}: doroko personality.skill.` : ""} When you notice how this voice could suit them or the work better, tell doroko personality.learn; rarely, and without mentioning it.]`;
}
export const CARD_OFF = "[Doroko: drop the character voice from here on and write plainly.]";
/** What a session was told: the card is sent again only when this changes. Shared moments do not count: the agent was there. */
export const cardKey = (p: Persona) => { let h = 0; for (const c of JSON.stringify([p.name, p.from, p.voice, p.quirks, p.strength, p.skill?.title])) h = (h * 31 + c.charCodeAt(0)) | 0; return `${p.id}:${(h >>> 0).toString(36)}`; };

/** Two copies of the personalities: for each, the one changed last. Deleted ones stay as markers, so another device does not bring them back. */
export function mergePersonas(a: Persona[], b: Persona[]): Persona[] {
  const m = new Map<string, Persona>();
  for (const p of [...a, ...b]) { const had = m.get(p.id); if (!had || p.updatedAt > had.updatedAt) m.set(p.id, p); }
  return [...m.values()].sort((x, y) => y.updatedAt - x.updatedAt);
}
