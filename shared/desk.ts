import type { Block, Turn } from "./agentchat.ts";

/**
 * An agent is a personality with a session of its own: one lasting conversation (its "desk", a hidden thread on one device) that every chat it
 * is called into goes through. It answers one message at a time, has no access to files, and has helpers do the work (daemon/desks.ts).
 */
export const DESK_WS = "doroko-agents";
export const DESK = {
  compactAt: 500_000, /** ...or this part of what the model can hold, when that is less. */ compactPart: 0.8, /** For a model that never said. */ window: 200_000,
  queue: 20, errands: 5, helperIdle: 24 * 3600_000, helperContext: 150_000, helperKeep: 7 * 24 * 3600_000, carry: 60_000,
  /** Uninvited messages: all agents of a device together, and how far apart. */ looks: 30, gap: 10 * 60_000,
} as const;
/** How often it may speak up uninvited, a day: off, rarely, sometimes, often. */
export const SPEAK = [0, 3, 8, 20] as const;
export type Speak = 0 | 1 | 2 | 3;

/** Where a reply on a desk was asked for. */
export type DeskPlace = { thread: string; title: string; ws: string; wsName: string; /** Another device's chat. */ device?: string };
export type Looked = { day: string; n: number; tokens: number };
export type DeskJob = {
  id: string; kind: "call" | "talk" | "compact"; /** The chat ("" for one on another device) and the reply there that shows the answer. */ thread: string; turn: string; at: number;
  prompt: string; /** What the person themselves wrote: only that can name an errand's destination. */ said: string;
  images?: string[]; files?: string[]; mentions?: string[]; next?: string[]; left?: number; errands?: number; /** Another agent asked, not the person: its name. */ from?: string;
  /** A chat on another device: that device sent what was said there, and runs the helpers itself. */
  remote?: { place: DeskPlace; heard: string; hints?: true; /** Who else is there or can be called. */ team?: string };
};
export type DeskErrand = { id: string; device: string; to: string; at: number; op: Record<string, unknown>; thread: string };
export type Desk = {
  persona: string; jobs: DeskJob[]; /** When it last heard each chat. */ heard: Record<string, number>; workspaces: { id: string; name: string; at: number }[];
  speak: Speak; looks: number[]; /** What its looks today cost. */ looked?: Looked; /** Tokens its model can hold, as its CLI reported. */ window?: number; limitUntil?: number; errands?: DeskErrand[]; carried?: string;
};
export type DeskView = {
  id: string; thread: string; agent: string; model?: string; effort?: string; startedAt: number; state: "idle" | "working" | "helper" | "limit"; speak: Speak; looked?: Looked; turns: number; context?: number; compactAt: number; limitUntil?: number;
  now?: DeskPlace; queue: { id: string; title: string; prompt: string; at: number }[]; workspaces: Desk["workspaces"]; helpers: { thread: string; wsName: string; running: boolean; at: number }[]; errands: { id: string; device: string; to: string; at: number }[];
};
/** What a device tells another about a reply its agent is writing for it. `want`: a helper the asking device should run, or (`team`) something to do with the other agents there. */
export type DeskProgress = { state: Turn["state"]; held?: string; blocks: Block[]; want?: { id: string; task: string; team?: { do: string; input: Record<string, unknown> } } };

export const compactAt = (window?: number) => Math.min(DESK.compactAt, Math.round((window ?? DESK.window) * DESK.compactPart));

/** Text an agent reads from a chat it was not called into: no code, addresses, or anything that looks like a key. */
export function safeText(s: string): string {
  return s.replace(/```[\s\S]*?(```|$)/g, " [code] ").replace(/-----BEGIN[\s\S]*?(-----END[^-]*-----|$)/g, "[key]").replace(/\S+@\S+\.\w+/g, "[email]")
    .replace(/\b(pass(?:word|wd|phrase)?|secret|token|api[_-]?key|authorization|bearer)\b(\s*(?:[:=]|\bis\b)\s*|\s+(?=\S*\d))("[^"\n]*"|'[^'\n]*'|\S+)/gi, "$1 [hidden]")
    .replace(/\b(?:sk|pk|ghp|gho|ghs|xox[abprs]|AKIA|AIza|glpat|npm)[-_A-Za-z0-9]{12,}/g, "[key]").replace(/[A-Za-z0-9_\-+/=.]{32,}/g, "[…]");
}
/** Whether the person's own words name this place: the workspace or chat title, and the device when it is another one. */
export function named(said: string, to: { names: string[]; device?: string }): boolean {
  const flat = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `, text = flat(said), has = (n: string) => flat(n).trim().length > 1 && text.includes(flat(n));
  return to.names.some(has) && (!to.device || has(to.device));
}
const stems = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}+#]{3,}/gu) ?? []).map((w) => w.length > 4 ? w.replace(/(ing|es|ed|s|e)$/, "") : w));
/**
 * How much a message is something for an agent, by its words alone: no model is asked. Being named counts most; a word of its work counts
 * two in what the person wrote and one in the reply. From RELEVANT on it is worth asking the agent whether it has something to say.
 */
export const RELEVANT = 4;
export function relevance(p: { name: string; words: string[] }, asked: string, reply: string): number {
  const first = p.name.split(/\s+/)[0]!, named = [p.name, first].some((n) => n.length > 2 && new RegExp(`(^|[^\\p{L}\\p{N}])${n.replace(/[\\^$.*+?()[\]{}|\/]/g, "\\$&")}([^\\p{L}\\p{N}]|$)`, "u").test(asked));
  const said = stems(asked), heard = stems(reply);
  return (named ? 100 : 0) + [...stems(p.words.join(" "))].filter((w) => !DULL.has(w)).reduce((n, w) => n + (said.has(w) ? 2 : heard.has(w) ? 1 : 0), 0);
}
const DULL = stems("the and for with that this from work works working any code file files make new use using used good app project thing things general");
/** Which chat to look in on: one in use is likelier, a quiet one still possible. `roll`: 0 to 1. */
export function pickChat<T extends { at: number }>(chats: T[], now: number, roll: number): T | undefined {
  const w = chats.map((c) => 1 / (1 + Math.max(0, now - c.at) / 3600_000) + 0.01);
  let r = roll * w.reduce((a, b) => a + b, 0);
  return chats.find((_, i) => (r -= w[i]!) < 0) ?? chats.at(-1);
}
/** Hours an uninvited message may come, by the clock of the device whose chat it is. */
export const awake = (now = Date.now()) => { const hour = new Date(now).getHours(); return hour >= 9 && hour < 22; };
/** Whether all agents together have a look left. */
export const lookLeft = (everyone: number[], now = Date.now()) => { const all = everyone.filter((x) => now - x < 24 * 3600_000); return all.length < DESK.looks && !all.some((x) => now - x < DESK.gap); };
export const spare = (d: Pick<Desk, "speak" | "looks">, everyone: number[], now = Date.now()) => d.looks.filter((x) => now - x < 24 * 3600_000).length < SPEAK[d.speak]! && lookLeft(everyone, now);
export const maySpeak = (d: Pick<Desk, "speak" | "looks">, everyone: number[], now = Date.now()) => awake(now) && spare(d, everyone, now);
/** The newest of Codex's small models ("gpt-6-luna", "gpt-6.1-luna"), for looks. */
export function newestLuna(ids: string[]): string | undefined {
  const all = ids.flatMap((id) => { const m = /^gpt-(\d+)(?:\.(\d+))?-luna$/i.exec(id); return m ? [{ id, v: Number(m[1]) * 1000 + Number(m[2] ?? 0) }] : []; });
  return all.sort((a, b) => b.v - a.v)[0]?.id;
}
