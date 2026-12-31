import type { PersonaRef } from "./persona.ts";
import { cleanLesson, line, type LessonKind } from "./lessons.ts";
import { mentions, touches } from "./desk.ts";
import type { Turn } from "./agentchat.ts";

/**
 * How agents read along like people who work together: they wait for a pause, one follows a piece of work and remembers what it thought, and
 * most of the time a nod is enough. Who reads costs nothing; only the reading itself asks a (small) model.
 */
export const FOLLOW = {
  /** Quiet for about this long before anyone reads (never the same twice). */ pause: 150_000, /** While the person keeps writing, the chance after each reply that someone glances over. */ glance: 0.3, /** The chance that one who follows a chat reads on though nothing there is about its work. */ stay: 0.15, /** Never quiet: read after this long anyway. */ longest: 20 * 60_000,
  /** Remarks nobody took up before it holds back. */ ignored: 3, /** Most days until it comes back to something. */ back: 14,
  chats: 40, keep: 30 * 24 * 3600_000, interests: 24, note: 90, /** Messages from the person that one who spoke or was called stays for, at most. */ company: 10,
} as const;
export type Mark = "agree" | "look" | "warn";
export const MARKS: Record<Mark, string> = { agree: "👍", look: "👀", warn: "⚠️" };
export const isMark = (v: unknown): v is Mark => v === "agree" || v === "look" || v === "warn";
/** An agent was given this message, or (`on`: "ask") the prompt of a reply. Written down by Doroko itself, when the words really went into that agent's model. */
export type Receipt = PersonaRef & { at: number; on?: "ask"; /** It was told of this one message while it worked in another thread: the messages before it here it has not read. */ aside?: true };
export type Seen = PersonaRef & { at: number; /** It nodded, is keeping an eye on it, or sees a risk. */ mark?: Mark; /** In a few words. */ note?: string; /** It had enough of this chat and went to read something else. */ moved?: true };

/** What anyone can put on a message or a reply: the person, and the agents called there. Readers keep to the first three. */
export const REACTIONS = { ...MARKS, done: "✅", love: "❤️", laugh: "😄", party: "🎉" } as const;
export type Emote = keyof typeof REACTIONS;
export const EMOTES = Object.keys(REACTIONS) as Emote[];
export const isEmote = (v: unknown): v is Emote => typeof v === "string" && Object.hasOwn(REACTIONS, v);
/** The person, among those who reacted. */
export const YOU = "you";
export type Reaction = { /** A personality's id, or YOU. */ id: string; name: string; mark: Emote; at: number; /** On the message itself, not on the reply to it. */ on?: "ask"; note?: string };
/** With one reaction set or taken back. The same one twice by the same one is still one. */
export function reacted(list: readonly Reaction[] | undefined, r: Reaction, set = true): Reaction[] {
  const rest = (list ?? []).filter((x) => x.id !== r.id || x.mark !== r.mark || x.on !== r.on);
  return set ? [...rest, r].slice(-40) : rest;
}
/** Told to a chat's coding agent. quiet() below does what it says. */
export const QUIET = `Be a colleague, not an answering machine. When the person's message leaves you nothing to do or say (thanks, "ok", "it works", a remark meant for someone else), do not write a reply. Send only one of ${["👍", "❤️", "😄", "🎉", "✅"].join(" ")} and nothing else: Doroko puts it on their message as your reaction. Or send exactly (no reply) to stay silent. This also holds when you had asked something and they did not answer it: "it works" after "Shall I commit?" gets a 👍, not the question again, a reminder, or word that you are still waiting. Your question stays open by itself. A question, a request, a decision you were waiting for or a go-ahead always gets work or words.`;
/** A longer text is an answer, whatever it ends with. */
const SHORT = 300;
/** Whether a running reply may still come to nothing, or to a reaction only: it did nothing yet and wrote little. */
export const undecided = (blocks: Turn["blocks"]): boolean => blocks.every((b) => b.k === "text") && bare(blocks.map((b) => b.k === "text" ? b.text : "").join("")).length < SHORT;
const bare = (s: string) => s.replace(/\uFE0F/g, "").trim();
/** The wish to stay silent with nothing around it, however it is wrapped: some leave out the brackets. */
const SILENT = /^\W*no reply(?: (?:is )?(?:needed|necessary|required))?\W*$/i;
/** Whether its last words are that it says nothing. */
export const saysNothing = (words: string) => SILENT.test(bare(words)) || /\(no reply\)\W*$/i.test(words);
/** A finished reply that is only a reaction, or a wish to stay silent, becomes just that. `silent`: whether it may be the second. `to`: the reply it answers, when that is no message of the person's. */
export function quiet(turn: Turn, by: { id: string; name: string }, silent = true, to?: Turn): boolean {
  if (turn.state !== "done") return false;
  const said = bare(turn.blocks.map((b) => b.k === "text" ? b.text : "").join("")), mark = EMOTES.find((m) => bare(REACTIONS[m]) === said);
  if (mark && !turn.prompt && !to) return false;
  if (!mark && !(silent && (SILENT.test(said) || said.length < SHORT && /\(no reply\)\W*$/i.test(said)))) return false; // (some say first that they will say nothing)
  turn.blocks = turn.blocks.filter((b) => b.k !== "text"); turn.quiet = true;
  if (mark) (to ?? turn).reacts = reacted((to ?? turn).reacts, { ...by, mark, at: Date.now(), ...(!to || to.message ? { on: "ask" as const } : {}) });
  return true;
}
/** What shows under a message ("ask") or under a reply, by kind: reactions, and the nods of those who only read it. */
export function reactionsOn(turn: Pick<Turn, "seen" | "reacts">, on?: "ask"): { mark: Emote; by: { id: string; name: string; note?: string }[] }[] {
  const all = [...(on ? [] : (turn.seen ?? []).flatMap((s) => s.mark ? [{ id: s.id, name: s.name, mark: s.mark as Emote, note: s.note }] : [])), ...(turn.reacts ?? []).filter((x) => x.on === on)];
  return EMOTES.flatMap((mark) => { const by = new Map(all.filter((x) => x.mark === mark).map((x) => [x.id, { id: x.id, name: x.name, ...(x.note ? { note: x.note } : {}) }])); return by.size ? [{ mark, by: [...by.values()] }] : []; });
}

/** What the main agent makes of what others wrote in its chat: nothing, a reaction, or it answers. */
export function parseHeard(raw: string): { answer: boolean; mark?: Emote; leave?: true } {
  if (/^\W*LEAVE\b/i.test(raw)) return { answer: false, leave: true };
  const m = /^\W*(NOTHING|REACT|ANSWER)\b\W*(\w*)/im.exec(raw), mark = m?.[2]?.toLowerCase();
  return { answer: m?.[1]?.toUpperCase() === "ANSWER", ...(m?.[1]?.toUpperCase() === "REACT" && isEmote(mark) ? { mark } : {}) };
}

/** What came of one reading. */
export type Reading = { say: string; mark?: Mark; note?: string; thought?: string; learn?: { kind: LessonKind; topic: string; text: string }; drawn?: string; back?: { days: number; what: string }; bring?: string; leave?: true; moved?: true; /** It wants to see what the coding agent ran before it makes up its mind. */ open?: true };
/** What a reading left, on the agent's own page. */
export type Kept = Pick<Reading, "mark" | "note" | "thought" | "learn" | "drawn" | "back" | "moved">;
/** One plain line that may be kept: no addresses, nothing like a key. */
export const plainLine = (v: unknown, kind: LessonKind = "view") => cleanLesson({ id: "000000", kind, topic: "x", text: v })?.text ?? "";
/** `named`: the person addressed it, so it needs no reason to speak, and may be told to leave. */
export function parseReading(raw: string, named = false): Reading {
  const out: Reading = { say: "" }, parts: { key: string; text: string }[] = [], loose: string[] = [];
  for (const row of raw.split("\n")) {
    const m = /^[\s*_`#>-]*(SAY|MARK|THOUGHT|LEARN|DRAWN|BACK|BRING|LEAVE|MOVE|OPEN)\b[*_`]*[ :]*(.*)$/.exec(row);
    if (m) parts.push({ key: m[1]!, text: m[2]!.trim() }); else if (parts.at(-1)?.key === "SAY") parts.at(-1)!.text += "\n" + row; else loose.push(row);
  }
  const nothing = (s: string) => !s || /^\W*(NOTHING|NONE)\b/i.test(s), hold = (s: string) => { if (!out.mark) { out.mark = "look"; const n = line(s, FOLLOW.note); if (n) out.note = n; } };
  for (const { key, text } of parts) {
    if (key === "MOVE") { out.moved = true; continue; }
    if (key === "OPEN") { out.open = true; continue; }
    if (key === "LEAVE") { if (named) out.leave = true; continue; }
    if (nothing(text)) continue;
    if (key === "SAY") {
      const m = /^\W*(risk|mistake|link|answer)\W*:\s*([\s\S]+)$/i.exec(text), said = (m ? m[2]! : text).trim().slice(0, 600);
      if (m || named) out.say ||= said; else hold(said); // no reason to speak: it keeps an eye on it
    } else if (key === "MARK") {
      const m = /^\W*(agree|look|warn)\W*(.*)$/i.exec(text); if (!m) continue;
      out.mark = m[1]!.toLowerCase() as Mark; const n = line(m[2], FOLLOW.note); if (n) out.note = n; else delete out.note;
    } else if (key === "THOUGHT") { const x = plainLine(text); if (x) out.thought = x; }
    else if (key === "LEARN") { const m = /^\W*(fact|taste|view)\W+([^:]{2,60}):\s*(.+)$/i.exec(text), l = m && cleanLesson({ id: "000000", kind: m[1]!.toLowerCase(), topic: m[2], text: m[3] }); if (l) out.learn = { kind: l.kind, topic: l.topic, text: l.text }; }
    else if (key === "DRAWN") { const x = line(text, 32).toLowerCase().replace(/[.;:]+$/, ""); if (x) out.drawn = x; }
    else if (key === "BACK") { const m = /^\W*(\d{1,2})\s*d\w*\W*:?\s*(.+)$/i.exec(text), what = m && plainLine(m[2]); if (m && what) out.back = { days: Math.min(FOLLOW.back, Math.max(1, Number(m[1]))), what }; }
    else if (key === "BRING") { const x = line(text.replace(/^@/, ""), 60); if (x) out.bring = x; }
  }
  const rest = loose.join("\n").trim();
  if (!parts.length && !nothing(rest)) { if (named) out.say = rest.slice(0, 600); else hold(rest); }
  return out;
}

/** What the person made of a remark nobody asked for: they took it up, or went on without it. Undefined until they wrote again. */
export function takenUp(turns: readonly Turn[], at: number): boolean | undefined {
  const x = turns[at]!, vote = x.persona?.vote; if (vote) return vote > 0;
  if (x.reacts?.some((r) => r.id === YOU && r.mark !== "warn" && r.mark !== "look")) return true;
  const said = x.blocks.map((b) => b.k === "text" ? b.text : "").join(" "), next = turns.slice(at + 1).filter((y) => y.prompt && !y.imported && (!y.via || ["queue", "steer", "answer", "call"].includes(y.via))).slice(0, 2);
  return next.length ? next.some((y) => mentions(x.persona?.name ?? "", y.prompt) || touches(said, y.prompt)) : undefined;
}
/** From its latest remarks, newest first: -1 when the last few were passed over, 1 when the last one was welcome. */
export function welcome(latest: (boolean | undefined)[]): -1 | 0 | 1 {
  const known = latest.filter((x) => x !== undefined);
  return known[0] ? 1 : known.length >= FOLLOW.ignored && known.slice(0, FOLLOW.ignored).every((x) => !x) ? -1 : 0;
}

/** How many readings with nothing to show for it an agent stays for: not the same for each, nor each time. */
export const patience = (id: string, turn: string) => { let h = 7; for (const c of id + turn) h = (h * 31 + c.charCodeAt(0)) >>> 0; return 2 + h % 3; };
/**
 * Who is still around in a chat because they were called or spoke there, as people stay for a while after a talk: with their last word, and how
 * often they read on in silence since. One that moved on, or sat through more than its patience, is gone until it speaks or is called again.
 */
export function around(turns: readonly Turn[], last: Turn): Map<string, { said: Turn; silent: number }> {
  const here = new Map<string, { said: Turn; silent: number }>(), quiet = new Map<string, number>(), gone = new Set<string>(); let messages = 0;
  for (let i = turns.indexOf(last) - 1; i >= 0; i--) {
    const x = turns[i]!; if (x.imported) break;
    for (const s of x.seen ?? []) if (!here.has(s.id)) { if (s.moved) gone.add(s.id); if (!s.mark) quiet.set(s.id, (quiet.get(s.id) ?? 0) + 1); }
    const id = x.persona?.id;
    if (id && x.guest && x.via !== "agent" && x.state === "done" && !here.has(id) && !gone.has(id) && x.blocks.some((b) => b.k === "text" && b.text.trim())) {
      const silent = quiet.get(id) ?? 0; if (silent < patience(id, x.id)) here.set(id, { said: x, silent }); else gone.add(id);
    }
    if (x.prompt && (!x.via || ["queue", "steer", "answer", "call"].includes(x.via)) && ++messages >= FOLLOW.company) break;
  }
  return here;
}

const STOP = /\b(?:stop|sop|stpo|sotp|stopp|quit|don'?t|do not|doesn'?t|does not|need ?n'?t|no need|no longer|no more)\b/i, READING = /\b(?:read(?:ing|in|ign)?|reding|raeding|readng|lurk(?:ing|ign)?|listening|eavesdropping)\b/i;
const HERE = /^(?:\W*\b(?:along|here|in|on|it|us|me|this|that|the|my|our|side|chat|chats|thread|threads|conversation|conversations|any|more|anymore|please|pls|plz|now|ok|okay|thanks|and|too|either)\b)*\W*$/i;
const GO = /\b(?:go(?:ing)? away|get out|get lost|step out|leave(?=\W*$|\s+(?:us|now|please|(?:this|the)\s+(?:chat|thread|conversation|talk))\b))\b/i, NOT = /\b(?:not|never|don'?t|no need to)\b/i;
/** Which agents a message tells to stop reading along or to go ("Zib, stop reading this", "Tom, go away"). Only plain words to that effect: "stop reading the file" is work. */
export function sentAway<T extends { name: string }>(text: string, agents: T[]): T[] {
  const out = new Set<T>();
  for (const s of text.replace(/```[\s\S]*?(```|$)|`[^`\n]*`/g, " ").split(/[.!?;\n]+/)) {
    const go = GO.exec(s), stop = go && !NOT.test(s.slice(0, go.index)) ? go : STOP.exec(s), rest = stop && s.slice(stop.index), verb = rest && (stop === go ? go && GO.exec(rest) : READING.exec(rest));
    if (stop && /\b(?:why|did|does|has|when|how|if)\b/i.test(s.slice(0, stop.index))) continue; // about it, not a wish
    if (!verb || s.trim().split(/\s+/).length > 16) continue;
    const after = rest.slice(verb.index + verb[0].length), bare = agents.reduce((x, a) => x.replace(new RegExp(`(?<![\\p{L}\\p{N}])@?${a.name.split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, ".")).join("[\\s-]")}(?![\\p{L}\\p{N}])`, "iu"), " ").replace(new RegExp(`(^|\\W)@?${a.name.split(/\s+/)[0]!.replace(/[^\p{L}\p{N}]/gu, ".")}(?=\\W|$)`, "iu"), " "), after);
    if (!HERE.test(bare)) continue;
    if (/\b(?:all|every|any|other)\s*(?:the\s+|my\s+)?(?:agents?|one|body)\b|\bagents\b|\ball of you\b/i.test(s)) agents.forEach((a) => out.add(a)); else for (const a of agents) if (mentions(a.name, s)) out.add(a);
  }
  return [...out];
}

const FILLER = /^(?:hey|hi|ok|okay|and|or|please|pls|plz|now|thanks|thank|you|u|can|could|should|just|all|of|every|any|everyone|everybody|agents?|the|my|this|that|it|here|in|on|to|have|has|need|nt|me|us|be|for|along|chat|chats|thread|threads|conversation|any|more|anymore|longer|no|too|also|both|with|so|well|go|goes)$/i;
/** The same, but only when the message says nothing else: then nobody has to answer it. */
export function onlySentAway<T extends { name: string }>(text: string, agents: T[]): T[] {
  const who = sentAway(text, agents), own = new Set(who.flatMap((a) => a.name.toLowerCase().split(/[^\p{L}\p{N}]+/u)));
  const rest = text.replace(new RegExp(GO.source, "gi"), " ").replace(new RegExp(STOP.source, "gi"), " ").replace(new RegExp(READING.source, "gi"), " ").match(/[\p{L}\p{N}]+/gu) ?? [];
  return rest.every((w) => FILLER.test(w) || own.has(w.toLowerCase()) || who.some((a) => mentions(a.name, w))) ? who : [];
}

// ---------------- in its own room ----------------
/** notes/following.md: one line for each chat it reads along in. */
export type Followed = { thread: string; device?: string; title: string; thought: string; day: string; back?: { day: string; what: string } };
export const FOLLOWING_TOP = '# What I am following\n\nOne line for each chat I read along in: what I think is going on there. `back`: the day I look again, and what I want to know.\n';
const ROW = /^\s*-\s+([0-9a-f]{16})(?: on ([^,"]+))?, "([^"]*)": (.*?) \((\d{4}-\d\d-\d\d)(?:; back (\d{4}-\d\d-\d\d): (.*))?\)\s*$/;
export const dayOf = (now: number) => { const d = new Date(now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
export const parseFollowing = (text: string): Followed[] => text.split("\n").flatMap((row) => { const m = ROW.exec(row); return m ? [{ thread: m[1]!, ...(m[2] ? { device: m[2].trim() } : {}), title: m[3]!, thought: m[4]!, day: m[5]!, ...(m[6] && m[7] ? { back: { day: m[6], what: m[7] } } : {}) }] : []; });
const rowOf = (f: Followed) => `- ${f.thread}${f.device ? ` on ${f.device}` : ""}, "${f.title.replace(/["\r\n]/g, " ")}": ${f.thought} (${f.day}${f.back ? `; back ${f.back.day}: ${f.back.what}` : ""})`;
export const sameChat = (a: { thread: string; device?: string }, b: { thread: string; device?: string }) => a.thread === b.thread && (a.device ?? "").toLowerCase() === (b.device ?? "").toLowerCase();
/** The file with one line set or (`next` undefined) taken out. Other text in it stays. */
export function setFollowing(text: string | undefined, chat: { thread: string; device?: string }, next: Followed | undefined, now: number): string {
  const rows = (text ?? FOLLOWING_TOP).replace(/\s*$/, "").split("\n"), other = rows.filter((r) => !ROW.test(r)), old = dayOf(now - FOLLOW.keep);
  const list = parseFollowing(rows.join("\n")).filter((f) => !sameChat(f, chat) && (f.day >= old || f.back)).slice(0, FOLLOW.chats - 1);
  const all = [...(next ? [next] : []), ...list];
  return other.join("\n").replace(/\s*$/, "\n") + (all.length ? "\n" + all.map(rowOf).join("\n") + "\n" : "");
}
/** notes/interests.md: what it is drawn to, and how often it was. */
export const INTERESTS_TOP = "# What I am drawn to\n\n`- topic (how often it caught me)`. It decides what I read when nobody asks.\n";
const TASTE = /^\s*[-*]\s+(.+?)(?:\s*\((\d{1,3})\))?\s*$/;
export const parseInterests = (text: string) => text.split("\n").flatMap((row) => { const m = TASTE.exec(row), topic = m && line(m[1], 32).toLowerCase(); return topic ? [{ topic, n: Math.max(1, Number(m![2] ?? 1)) }] : []; }).sort((a, b) => b.n - a.n);
export function addInterest(text: string | undefined, topic: string): string {
  const rows = (text ?? INTERESTS_TOP).split("\n"), other = rows.filter((r) => !TASTE.test(r)); let list = parseInterests(rows.join("\n"));
  const had = list.find((x) => x.topic === topic || touches(x.topic, topic, x.topic.includes(" ") ? 2 : 1));
  if (had) had.n++; else list.push({ topic, n: 1 });
  if (list.reduce((n, x) => n + x.n, 0) > 60) list = list.map((x) => ({ ...x, n: Math.floor(x.n / 2) })).filter((x) => x.n || x.topic === topic).map((x) => ({ ...x, n: Math.max(1, x.n) })); // old tastes fade
  if (list.length > FOLLOW.interests) list = list.sort((a, b) => b.n - a.n).filter((x, i) => i < FOLLOW.interests - 1 || x.topic === topic).slice(0, FOLLOW.interests);
  return other.join("\n").replace(/\s*$/, "\n") + "\n" + list.sort((a, b) => b.n - a.n).map((x) => `- ${x.topic} (${x.n})`).join("\n") + "\n";
}
