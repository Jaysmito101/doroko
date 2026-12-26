import type { Block, Turn } from "./agentchat.ts";

/**
 * An agent is a personality with a session of its own: one lasting conversation (its "desk", a hidden thread on one device) that every chat it
 * is called into goes through. It answers one message at a time, has no access to files, and has helpers do the work (daemon/desks.ts).
 */
export const DESK_WS = "doroko-agents";
export const DESK = {
  compactAt: 500_000, /** ...or this part of what the model can hold, when that is less. */ compactPart: 0.8, /** For a model that never said. */ window: 200_000,
  queue: 20, errands: 5, helperIdle: 24 * 3600_000, helperContext: 150_000, helperKeep: 7 * 24 * 3600_000, carry: 60_000,
  /** Uninvited messages: all agents of a device together, and how far apart. */ looks: 12, gap: 30 * 60_000,
} as const;
/** How often it may speak up uninvited, a day: off, rarely, sometimes, often. */
export const SPEAK = [0, 1, 3, 8] as const;
export type Speak = 0 | 1 | 2 | 3;

/** Where a reply on a desk was asked for. */
export type DeskPlace = { thread: string; title: string; ws: string; wsName: string; /** Another device's chat. */ device?: string };
export type DeskJob = {
  id: string; kind: "call" | "talk" | "look" | "compact"; /** The chat ("" for one on another device) and the reply there that shows the answer. */ thread: string; turn: string; at: number;
  prompt: string; /** What the person themselves wrote: only that can name an errand's destination. */ said: string;
  images?: string[]; files?: string[]; mentions?: string[]; next?: string[]; left?: number; errands?: number;
  /** A chat on another device: that device sent what was said there, and runs the helpers itself. */
  remote?: { place: DeskPlace; heard: string; hints?: true };
};
export type DeskErrand = { id: string; device: string; to: string; at: number; op: Record<string, unknown>; thread: string };
export type Desk = {
  persona: string; jobs: DeskJob[]; /** When it last heard each chat. */ heard: Record<string, number>; workspaces: { id: string; name: string; at: number }[];
  speak: Speak; looks: number[]; /** Tokens its model can hold, as its CLI reported. */ window?: number; limitUntil?: number; errands?: DeskErrand[]; carried?: string;
};
export type DeskView = {
  id: string; thread: string; agent: string; model?: string; effort?: string; startedAt: number; state: "idle" | "working" | "helper" | "limit"; speak: Speak; turns: number; context?: number; compactAt: number; limitUntil?: number;
  now?: DeskPlace; queue: { id: string; title: string; prompt: string; at: number }[]; workspaces: Desk["workspaces"]; helpers: { thread: string; wsName: string; running: boolean; at: number }[]; errands: { id: string; device: string; to: string; at: number }[];
};
/** What a device tells another about a reply its agent is writing for it. `want`: a helper the asking device should run. */
export type DeskProgress = { state: Turn["state"]; held?: string; blocks: Block[]; want?: { id: string; task: string } };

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
/** Which chat to look in on: one in use is likelier, a quiet one still possible. `roll`: 0 to 1. */
export function pickChat<T extends { at: number }>(chats: T[], now: number, roll: number): T | undefined {
  const w = chats.map((c) => 1 / (1 + Math.max(0, now - c.at) / 3600_000) + 0.01);
  let r = roll * w.reduce((a, b) => a + b, 0);
  return chats.find((_, i) => (r -= w[i]!) < 0) ?? chats.at(-1);
}
export function maySpeak(d: Pick<Desk, "speak" | "looks">, everyone: number[], now = Date.now()): boolean {
  const day = (l: number[]) => l.filter((x) => now - x < 24 * 3600_000), hour = new Date(now).getHours(), all = day(everyone);
  return hour >= 9 && hour < 22 && day(d.looks).length < SPEAK[d.speak]! && all.length < DESK.looks && !all.some((x) => now - x < DESK.gap);
}
