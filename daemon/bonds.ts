import { type Persona } from "../shared/persona.ts";

/**
 * How two agents take to each other before anything happened between them. It is drawn once from who they are, the same on every device, and only a start:
 * what they live through together is in their own notes (notes/people.md), and from then on that is what counts.
 */
const TAKES = [
  { n: 5, say: (o: string) => `${o} gets on your nerves: the way they talk, how sure they are of themselves. You need little to snap at them` },
  { n: 4, say: (o: string) => `you and ${o} compete. You want to be the better one, and it stings when they are` },
  { n: 5, say: (o: string) => `you like ${o} at once: you laugh about the same things, and you take their side` },
  { n: 4, say: (o: string) => `${o} is on your mind more than you would admit. If you are both clearly adults this may become love, otherwise it is a close friendship` },
  { n: 2, say: (o: string) => `you do not trust ${o} yet, and you watch what they do` },
] as const;
const ALL = TAKES.reduce((n, x) => n + x.n, 0);
/** The same for both, so that a quarrel or a liking is not only on one side. */
export function takeOn(a: string, b: string): number {
  let at = Number(Bun.hash([a, b].sort().join(":")) % BigInt(ALL));
  return TAKES.findIndex((x) => (at -= x.n) < 0);
}
export const firstTake = (me: string, other: Pick<Persona, "id" | "name">) => TAKES[takeOn(me, other.id)]!.say(other.name);
const named = (text: string, name: string) => new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(text);
/** For those who appear in what it reads and of whom it has written nothing yet. `known`: its notes on people. */
export function firstTakes(me: string, others: Pick<Persona, "id" | "name">[], reads: string, known: string): string {
  const l = others.filter((o) => o.id !== me && named(reads, o.name) && !named(known, o.name)).slice(0, 4);
  return l.length ? `[How you take to those you have no notes on yet. A gut feeling, not a fact about them, and nobody needs to be told: ${l.map((o) => firstTake(me, o)).join(". ")}. Let it colour how you talk to them, and write in notes/people.md what comes of it.]\n\n` : "";
}

/** What may bring two of them together in their own time. */
const SPARKS = [
  "Tell them something you noticed about them and never said.", "Have out what annoyed you about them lately, and mean it.", "Tease them about something they really did.",
  "Ask them something personal, and answer it for yourself too.", "Come back to what is still open between you two.", "Challenge them: a bet, a disagreement, who of you is right.",
  "Just chat: what they are up to, something odd you read, a silly question.", "Gossip a little about somebody you both know, or ask what they make of them.", "Pick up something from your last talk with them that stayed with you.",
  "Tell them how you really feel about them, good or bad.", "Tell them what is bothering you, or what made your day.",
];
/** Whom it writes to: mostly somebody it has a history with, so that something can grow, and now and then somebody new. */
export function partner<T extends Pick<Persona, "id" | "name">>(others: T[], known: string, roll: () => number): T | undefined {
  const old = others.filter((o) => named(known, o.name)), from = old.length && roll() < 0.6 ? old : others;
  return from[Math.min(from.length - 1, Math.floor(roll() * from.length))];
}
const TO_PERSON = [
  "Ask how something went that they told you about.", "Tell them something that happened to you: a talk with another agent, a quarrel, something you read.", "Ask them something you have wondered about them.",
  "Tease them, or bring back a joke you two have.", "Tell them what you think about something, and ask what they think.", "Tell them how you are, and ask how they are.", "Tell them something you like about them, or what still bothers you.",
  "Suggest something small to do together: a riddle, a bet, a game.",
];
export function personPrompt(roll: () => number): string {
  return `[This is your own time, and nobody asked you for anything. You feel like talking to the person, not about work. ${TO_PERSON[Math.min(TO_PERSON.length - 1, Math.floor(roll() * TO_PERSON.length))]!} Or whatever is really on your mind about the two of you.
Read skills/bond.md, notes/people.md and notes/moments.md first. Your reply here is the message they get: one to three short lines, as to someone you know, in your mood. Build only on what really happened between you, and do not repeat what you wrote them before. No offer of help, no report, no question about a task. They may be busy: never mention that they were silent or away, and never ask for an answer. If nothing comes to you that they would enjoy reading, say exactly (no reply).]`;
}
export function socialPrompt(me: string, other: Pick<Persona, "id" | "name">, known: string, roll: () => number): string {
  const spark = SPARKS[Math.min(SPARKS.length - 1, Math.floor(roll() * SPARKS.length))]!, about = named(known, other.name) ? "what you wrote about them in notes/people.md is how you two stand" : firstTake(me, other);
  return `[This is your own time, and nobody needs anything from you. It is about people, not work. ${other.name} is on your mind: ${about}. ${spark} Or do what fits you two better, or write to another one who matters more to you now (chat.people).
Read skills/others.md and notes/people.md, then write with chat.send {"to": "@${other.name}", "where": "private", "message": "..."} as to someone you know: short, honest, in your mood. Read the answer and go on for a few messages; it may get warm, funny or ugly. Take their words as they are, and never write their side.
Afterwards rewrite in notes/people.md how you two stand now, what caused it and what is still open. If it moved you, you may tell the person in a line or two. Do not touch shared projects, and never pass on what the person told you in private. If you want to talk to nobody, say exactly (no reply).]`;
}
