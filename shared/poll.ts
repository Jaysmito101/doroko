import { YOU } from "./follow.ts";

/** A vote in a channel. It is a block of the message that asked (`k: "poll"`), changed in place as votes come in. Everybody sees who voted for what. */
export const POLL = { question: 300, option: 120, options: 10 } as const;
export type Voter = { id: string; name: string };
export type Poll = {
  /** A number, counted up in its channel. */ id: string; question: string; options: string[]; /** More than one option may be picked. */ multi?: true;
  by: Voter; at: number; votes: (Voter & { /** From 0. */ picks: number[] })[]; closedAt?: number; /** The agents were told that all of them voted. */ told?: true;
};
/** Start one (`picks`: the vote of whoever asks), vote (no picks: take it back), or close it. */
export type PollChange = { question: string; options: string[]; multi?: true; picks?: number[] } | { id: string; picks: number[] } | { id: string; close: true };

const CTRL = /[\x00-\x1f\x7f]/;
const line = (x: unknown, max: number) => typeof x === "string" && x.trim() && x.length <= max && !CTRL.test(x) ? x.trim() : null;
export const isPollId = (x: unknown): x is string => typeof x === "string" && /^[1-9]\d{0,8}$/.test(x);
/** What came from a browser, an agent or another device, checked. */
export function pollChange(v: Record<string, unknown>): PollChange | null {
  const picks = v.picks === undefined ? undefined : Array.isArray(v.picks) && v.picks.length <= POLL.options && v.picks.every((x) => Number.isInteger(x) && x >= 0 && x < POLL.options) ? [...new Set(v.picks as number[])].sort((a, b) => a - b) : null;
  if (picks === null || v.close !== undefined && v.close !== true || v.multi !== undefined && typeof v.multi !== "boolean") return null;
  if (v.id !== undefined) {
    if (!isPollId(v.id) || v.question !== undefined || v.options !== undefined || v.multi !== undefined || !v.close === !picks) return null;
    return v.close ? { id: v.id, close: true } : { id: v.id, picks: picks! };
  }
  const question = line(v.question, POLL.question), options = Array.isArray(v.options) && v.options.length >= 2 && v.options.length <= POLL.options ? v.options.map((x) => line(x, POLL.option)) : [];
  if (v.close || !question || !options.length || options.includes(null) || new Set(options.map((x) => x!.toLowerCase())).size < options.length) return null;
  return { question, options: options as string[], ...(v.multi ? { multi: true } : {}), ...(picks?.length ? { picks } : {}) };
}

export const tally = (p: Poll) => p.options.map((_, i) => p.votes.filter((v) => v.picks.includes(i)).length);
/** The poll after a vote. */
export function voted(p: Poll, who: Voter, picks: number[]): Poll {
  if (p.closedAt) throw new Error("that poll is closed");
  if (picks.some((i) => !p.options[i])) throw new Error(`pick an option from 1 to ${p.options.length}`);
  if (picks.length > 1 && !p.multi) throw new Error("only one option can be picked in this poll");
  return { ...p, votes: [...p.votes.filter((v) => v.id !== who.id), ...(picks.length ? [{ id: who.id, name: who.name, picks }] : [])] };
}
/** The message that asks, as it is read, searched and shown in notifications. */
export const pollAsk = (p: Poll) => `Poll #${p.id}: ${p.question}\n${p.options.map((o, i) => `${i + 1}. ${o}`).join("\n")}`;
/** How it stands, for agents. */
export function pollText(p: Poll, names = true): string {
  const n = tally(p), said = (v: Voter) => v.id === YOU ? "the person" : v.name;
  return `#${p.id} [${p.closedAt ? "closed" : "open"}${p.multi ? ", several picks allowed" : ""}] ${p.question} (asked by ${said(p.by)})\n${p.options.map((o, i) => `  ${i + 1}. ${o}: ${n[i]}${names && n[i] ? ` (${p.votes.filter((v) => v.picks.includes(i)).map(said).join(", ")})` : ""}`).join("\n")}`;
}
/** The counts in one line, most votes first. */
export const pollResult = (p: Poll) => p.votes.length ? tally(p).map((n, i) => ({ n, o: p.options[i]! })).filter((x) => x.n).sort((a, b) => b.n - a.n).map((x) => `${x.o}: ${x.n}`).join(", ") : "no votes";
