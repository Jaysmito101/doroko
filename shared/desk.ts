import type { Block, Turn } from "./agentchat.ts";

/**
 * An agent is a personality with a session of its own: one lasting conversation (its "desk", a hidden thread on one device) that every chat it
 * is called into goes through. It answers one message at a time, has no access to files, and has helpers do the work (daemon/desks.ts).
 */
export const DESK_WS = "doroko-agents";
export const DESK = {
  compactAt: 500_000, /** ...or this part of what the model can hold, when that is less. */ compactPart: 0.8, /** For a model that never said. */ window: 200_000,
  queue: 20, errands: 5, helperIdle: 24 * 3600_000, helperContext: 150_000, helperKeep: 7 * 24 * 3600_000, carry: 60_000,
  /** Looks of their own accord: all agents of a device together, a day, and how far apart. */ looks: 30, gap: 10 * 60_000,
} as const;
/** The folder an agent keeps for itself (daemon/rooms.ts). `text`: the biggest file it handles as text; `chunk`: one piece on the wire (a multiple of 3). */
export const ROOM = { files: 1000, bytes: 100 * 1024 * 1024, text: 1024 * 1024, chunk: 3 * 256 * 1024 } as const;
export type RoomFile = { path: string; size: number; at: number };
/** How often it may go looking for something to say, a day: never (nor follow chats), rarely, sometimes, often. */
export const SPEAK = [0, 3, 8, 20] as const;
export type Speak = 0 | 1 | 2 | 3;
/** Times of its own a day, by how much it speaks up, and how far apart: for the person and the other agents, not for work. Reading chats is counted apart. */
export const OWN_TIME = { day: [0, 3, 8, 16], gap: [0, 3 * 3600_000, 90 * 60_000, 40 * 60_000], /** Between two agents who write to the person of their own accord. */ person: 40 * 60_000, /** One they did not answer is followed by another only after this, and then by none. */ again: 48 * 3600_000, /** Percent of the plan: what is left is for work. */ used: 80 } as const;

/** Where a reply on a desk was asked for. */
export type DeskPlace = { thread: string; title: string; ws: string; wsName: string; /** Another device's chat. */ device?: string; /** A channel (shared/channel.ts): it has no workspace, so an agent's helper works on the agent's own device. */ channel?: true };
export type Looked = { day: string; n: number; tokens: number; };
/** Something the person attached in a conversation, as an agent there knows it. */
export type Handed = { id: string; name: string; mime: string; size: number; file?: true; /** With the messages it is reading now. */ now?: true };
export const HANDED = 40;
export type DeskJob = {
  id: string; kind: "call" | "talk" | "compact"; /** The chat ("" for one on another device) and the reply there that shows the answer. */ thread: string; turn: string; at: number;
  prompt: string; /** What the person themselves wrote: only that can name an errand's destination. */ said: string;
  /** Work chosen after reading an open conversation. The prompt is private to this run. */
  participation?: "work" | "room"; /** It reads what was said after this. */ after?: number; /** Nothing new from the person: only agents wrote. */ quietly?: true;
  images?: string[]; files?: string[]; mentions?: string[]; next?: string[]; left?: number; errands?: number; /** Started again because the device restarted in the middle. */ restarts?: number; /** Put back because the plan's usage ran out in the middle, this often. */ limits?: number; /** Another agent asked, not the person: its name. */ from?: string; /** It is only asked whether it wants to join that chat. */ invite?: true;
  /** A chat on another device: that device sent what was said there, and runs the helpers itself. */
  remote?: { delegated?: true; place: DeskPlace; heard: string; hints?: true; /** Who else is there or can be called. */ team?: string; /** What is attached there: fetched from that device when it is needed. */ attached?: Handed[] };
};
export type DeskErrand = { id: string; device: string; to: string; at: number; op: Record<string, unknown>; thread: string };
export type DeskTarget = { thread: string; device?: string };
export type DeskPlan = {
  id: string; kind: "watch" | "later"; task: string; source?: DeskTarget; reply?: DeskTarget;
  at?: number; /** Minutes between runs, for one that repeats. */ every?: number; until?: number; cursor?: string; pending?: { id: string; text: string; /** Where it read what this is about. */ thread?: string };
  /** A watch covers the side threads too: how far it is in each. */ children?: Record<string, string>;
  /** What it read last. */ last?: { thread: string; title: string; at: number; said: string };
};
export type Desk = {
  plans?: DeskPlan[];
  /** When it had time of its own, lately. */ ownTime?: number[];
  /** The message it is answering now, so that a restart does not lose it. */ active?: DeskJob;
  persona: string; jobs: DeskJob[]; /** When it last heard each chat. */ heard: Record<string, number>; workspaces: { id: string; name: string; at: number }[];
  speak: Speak; looks: number[]; /** What its looks today cost. */ looked?: Looked; /** Tokens its model can hold, as its CLI reported. */ window?: number; limitUntil?: number; errands?: DeskErrand[]; carried?: string; /** Which daemon version its session began under. */ daemon?: string; /** The person let it forget everything before this turn. */ forgotAt?: number;
};
export type DeskView = {
  updatedAt: number; preview?: string; /** What it keeps in its own folder. */ room?: { files: number; bytes: number }; /** What it likes to read about, and how many chats it follows. */ drawn?: string[]; following?: number;
  plans?: Omit<DeskPlan, "pending" | "cursor" | "children">[];
  id: string; thread: string; agent: string; model?: string; effort?: string; startedAt: number; state: "idle" | "working" | "helper" | "limit"; speak: Speak; looked?: Looked; turns: number; context?: number; compactAt: number; limitUntil?: number;
  now?: DeskPlace; queue: { id: string; title: string; prompt: string; at: number }[]; workspaces: Desk["workspaces"]; helpers: { thread: string; wsName: string; running: boolean; at: number }[]; errands: { id: string; device: string; to: string; at: number }[];
};
/** What a device tells another about a reply its agent is writing for it. `want`: a helper the asking device should run, or (`team`) something to do with the other agents there. */
export type DeskProgress = { state: Turn["state"]; held?: string; blocks: Block[]; privateReply?: true; /** The page of one widget among them, which the asking device does not have yet (daemon/deskfollow.ts). */ page?: { key: string; html: string; data?: string }; want?: { id: string; task: string; team?: { do: string; input: Record<string, unknown> } } };

export const compactAt = (window?: number) => Math.min(DESK.compactAt, Math.round((window ?? DESK.window) * DESK.compactPart));

/** Text an agent reads from a chat it was not called into: no code, addresses, or anything that looks like a key. */
export function safeText(s: string): string {
  return s.replace(/```[\s\S]*?(```|$)/g, " [code] ").replace(/-----BEGIN[\s\S]*?(-----END[^-]*-----|$)/g, "[key]").replace(/\S+@\S+\.\w+/g, "[email]")
    .replace(/\b(pass(?:word|wd|phrase)|(?<!\d )pass|secret|token|api[_-]?key|authorization|bearer)\b(\s*(?:[:=]|\bis\b)\s*|\s+(?=\S*\d))("[^"\n]*"|'[^'\n]*'|\S+)/gi, "$1 [hidden]")
    .replace(/\b(?:sk|pk|ghp|gho|ghs|xox[abprs]|AKIA|AIza|glpat|npm)[-_A-Za-z0-9]{12,}/g, "[key]").replace(/[A-Za-z0-9_\-+/=.]{32,}/g, "[…]");
}
const plain = (s: string) => s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
const wordsOf = (s: string) => plain(s).match(/[\p{L}\p{N}+#]{3,}/gu) ?? [];
const stems = (s: string) => new Set(wordsOf(s).map((w) => w.length > 4 ? w.replace(/(ing|es|ed|s|e)$/, "") : w));
/** One letter wrong, missing, extra, or two swapped. */
function typo(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}
/** The same word, give or take an ending ("debug", "debugging") or a slip of the finger. */
const near = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 5 && (a.startsWith(b) || b.startsWith(a))) || (Math.min(a.length, b.length) >= 6 && a[0] === b[0] && typo(a, b));
const has = (all: Set<string>, w: string) => { if (all.has(w)) return true; if (w.length >= 5) for (const x of all) if (near(x, w)) return true; return false; };
/** Whether a message mentions an agent: any part of its name that is not an everyday word, however it is accented or capitalised, cut short ("morri") or slightly misspelt. */
export function mentions(name: string, text: string): boolean {
  const said = wordsOf(text), whole = plain(name).trim(), parts = wordsOf(name).filter((w) => !COMMON.has(w));
  if (!parts.length) return whole.length > 2 && ` ${plain(text).replace(/\s+/g, " ")} `.includes(` ${whole} `);
  return parts.slice(0, 1).some((n) => said.some((w) => w === n || (w.length >= 4 && w.length * 2 >= n.length && n.startsWith(w) && !COMMON.has(w)) || (n.length >= 5 && w.length >= 5 && w[0] === n[0] && typo(w, n))));
}
const COMMON = new Set("the and for with that this from you your are was not but she her his him its our who how why what when where one two old new big red all any can may will".split(" "));
/**
 * How much the talk in a chat is something for an agent, by its words alone: no model is asked. Being named counts most; a word of its work
 * counts two in what the person just wrote, one in the reply, and one when it only came up a little earlier. From RELEVANT on it is worth a
 * look, but never without a word of its work in what the person wrote: the chat's own agent says "commit" and "tests" whatever the topic is.
 */
export const RELEVANT = 4;
export function relevance(p: { name: string; words: string[] }, asked: string, reply: string, before = ""): number {
  const said = stems(asked), heard = stems(reply), past = stems(before); let mine = 0, rest = 0;
  for (const w of stems(p.words.join(" "))) if (!DULL.has(w) && !EVERYDAY.has(w)) { if (has(said, w)) mine += 2; else if (has(heard, w) || has(past, w)) rest += 1; }
  return (mentions(p.name, asked) ? 100 : 0) + (mine ? mine + rest : 0);
}
/** Words that say little about what someone is good at: they turn up in any long message. */
const GENERIC = stems("test tests testing build building feature features fix fixes bug bugs debug theme design review extract tool tools tooling plan planning system systems long term run running write writing read reading reply replies replying workspace track tracking watching reminders scheduling history document documents documentation support quality data list check checks release risk ui creative technical");
/** The words that set one agent apart: those that three or more of them list are nobody's own field. */
export function ownWords(words: string[], everyone: string[][]): string[] {
  const all = everyone.map((l) => stems(l.join(" ")));
  return [...stems(words.join(" "))].filter((w) => !DULL.has(w) && !EVERYDAY.has(w) && !GENERIC.has(w) && !COMMON.has(w) && all.filter((l) => l.has(w)).length < 3);
}
/**
 * Whether a chat is plainly about an agent's own field, so that it may come in without being called. Much stricter than `relevance`: only different words of
 * `ownWords` count, written out. Talking with just the chat's agent, the person must have used two of them, and the reply more; where several agents
 * talk (`group`) the talk itself counts too. 0: no.
 */
export function expertise(own: string[], asked: string, talk: string, group = false): number {
  const said = stems(asked), heard = stems(talk), uses = (all: Set<string>, w: string) => all.has(w) || w.length >= 6 && [...all].some((x) => x.length >= 6 && (x.startsWith(w) || w.startsWith(x)));
  let mine = 0, rest = 0; for (const w of own) if (uses(said, w)) mine++; else if (uses(heard, w)) rest++;
  const score = 2 * mine + rest;
  return (group ? mine + rest >= 3 && score >= 4 : mine >= 2 && score >= 6) ? score : 0;
}
/** Whether one remark mostly says what another already did: most of its words are in there. */
export function repeats(a: string, b: string): boolean {
  const said = stems(b), mine = [...stems(a)].filter((w) => !COMMON.has(w) && !DULL.has(w));
  return mine.length > 0 && mine.filter((w) => has(said, w)).length / mine.length >= 0.6;
}
/** Whether a text comes back to something another said: enough of its distinctive words are in there. */
export function touches(said: string, text: string, least = 2): boolean {
  const now = stems(text); let n = 0;
  for (const w of stems(said)) if (!COMMON.has(w) && !DULL.has(w) && !EVERYDAY.has(w) && has(now, w) && ++n >= least) return true;
  return false;
}
const DULL = stems("the and for with that this from work works working any code file files make new use using used good app project thing things general");
/** Words of nearly every chat here: they do not say that one is about an agent's work. */
const EVERYDAY = stems("chat chats message messages reply agent agents prompt prompts commit commits push release releases update updates change changes");
/** Which chat to look in on: one in use is likelier, a quiet one still possible, and one about what it is drawn to (`draw`) much more so. `roll`: 0 to 1. */
export function pickChat<T extends { at: number; draw?: number }>(chats: T[], now: number, roll: number): T | undefined {
  const w = chats.map((c) => (1 / (1 + Math.max(0, now - c.at) / 3600_000) + 0.01) * (1 + (c.draw ?? 0)));
  let r = roll * w.reduce((a, b) => a + b, 0);
  return chats.find((_, i) => (r -= w[i]!) < 0) ?? chats.at(-1);
}
/** Whether all agents together have a look of their own accord left. */
export const lookLeft = (everyone: number[], now = Date.now()) => { const all = everyone.filter((x) => now - x < 24 * 3600_000); return all.length < DESK.looks && !all.some((x) => now - x < DESK.gap); };
/** Whether an agent may go looking for something to say. Looks that a message called for are not counted, and not limited. */
export const maySpeak = (d: Pick<Desk, "speak" | "looks">, everyone: number[], now = Date.now()) => d.looks.filter((x) => now - x < 24 * 3600_000).length < SPEAK[d.speak]! && lookLeft(everyone, now);
/** The newest of Codex's small models ("gpt-6-luna", "gpt-6.1-luna"), for looks. */
export function newestLuna(ids: string[]): string | undefined {
  const all = ids.flatMap((id) => { const m = /^gpt-(\d+)(?:\.(\d+))?-luna$/i.exec(id); return m ? [{ id, v: Number(m[1]) * 1000 + Number(m[2] ?? 0) }] : []; });
  return all.sort((a, b) => b.v - a.v)[0]?.id;
}
