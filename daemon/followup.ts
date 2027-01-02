import type { Thread } from "../shared/agentchat.ts";
import { type Card, isChannel } from "../shared/channel.ts";
import { type Actor, DEFAULT_RULES, type Next, NUDGES, clockAt, nextStep, stepOf } from "../shared/channelflow.ts";
import { YOU } from "../shared/follow.ts";
import { HOST } from "../shared/persona.ts";
import * as chat from "./agentchat.ts";
import { asksText, handoff } from "./channelflow.ts";
import { threads } from "./chatstate.ts";
import * as desks from "./desks.ts";
import { FAILS, ROUNDS, hand, onward, reviewCall } from "./handoff.ts";
import type { Logger } from "./log.ts";
import { isPaused, resume } from "./pause.ts";
import * as personas from "./persona.ts";
import { agentPolicy, ownerPolicy } from "./policy.ts";
import { notify } from "./watch.ts";

/**
 * Nothing that was begun is forgotten. A call can be lost (a restart, a stop, an agent that says "I'll look" and does not), so a card that stands still is
 * brought up again: first with whoever is next, then with the channel's coordinator, and at last they are told to ask the person. After that it rests,
 * marked on the board, until something happens to it.
 */
const MIN = 60_000;
export const WAIT = { assign: MIN, start: 3 * MIN, still: 10 * MIN, /** Somebody pressed stop on the last reply there. */ stopped: 30 * MIN, lead: 15 * MIN, person: 30 * MIN, /** Out of usage for longer than this: others go on with its cards. */ out: 6 * 60 * MIN, /** A worker on a device that went away keeps nobody busy for ever. */ lost: 180 * MIN, /** Older cards were left on purpose. */ old: 14 * 24 * 60 * MIN } as const;
const rulesOf = (t: Thread) => t.channelRules ?? DEFAULT_RULES;
const member = (t: Thread, id: string) => personas.get(id) && desks.presenceOf(t).some((p) => p.id === id);
const leadOf = (t: Thread): Actor | undefined => t.lead && member(t, t.lead) ? { id: t.lead, name: personas.get(t.lead)!.name } : undefined;
const NOBODY: Actor = { id: "", name: "" };
/** It went round often enough: only the person can say how to go on. */
const spent = (c: Card, next: Next) => next.kind === "changes" && c.flow?.pr?.round && c.flow.pr.no === c.flow.revisions?.at(-1)?.no ? c.flow.pr.round > ROUNDS : next.kind === "changes" && c.flow!.revisions!.length >= ROUNDS && !c.flow!.reviews?.[c.flow!.revisions!.length]?.decisions.some((d) => !d.pass && d.by.id === YOU) || next.kind === "work" && (c.flow?.failed ?? 0) >= FAILS;

/** Whom to remind of a card now, if anybody. */
export function due(t: Thread, c: Card, now: number): { to: Actor; next: Next; n: number } | undefined {
  const next = nextStep(c, rulesOf(t), t.board), lead = leadOf(t);
  const since = Math.max(c.at, ...(c.after ?? []).map((id) => t.board!.find((x) => x.id === id)?.at ?? 0)); // free since the last of them
  if (!next || ["run", "approve"].includes(next.kind) || next.kind === "wait" && !/cancelled$/.test(next.text) || now - since > WAIT.old) return;
  const step = stepOf(c, next), n = c.flow?.nudged?.step === step ? c.flow.nudged.n : 0, at = c.flow?.thread ? threads.get(c.flow.thread) : undefined, last = at?.turnList.at(-1);
  if (n >= NUDGES || last?.state === "running" || next.who.some((x) => x.id === YOU)) return;
  const quiet = now - Math.max(since, n ? c.flow!.nudged!.at : 0, last ? last.postedAt ?? last.endedAt : 0);
  if (next.kind === "assign") return lead && !n && quiet >= WAIT.assign ? { to: lead, next, n: NUDGES - 1 } : undefined; // once: a list of things for later is no trouble
  const wait = n === 0 ? last?.state === "stopped" ? WAIT.stopped : next.kind === "start" ? c.after?.length && since > c.at ? 0 : WAIT.start : WAIT.still : n === 1 ? WAIT.lead : WAIT.person;
  if (quiet < wait) return;
  const doer = next.who.find((x) => member(t, x.id));
  if (spent(c, next)) return { to: doer ?? lead ?? NOBODY, next, n: NUDGES - 1 };
  if (n === 0 && doer) return { to: doer, next, n };
  if (n === 0 && next.kind === "review" && !next.who.length) return { to: NOBODY, next, n }; // nobody was called yet
  const to = lead ?? doer;
  return { to: to ?? NOBODY, next, n: !to ? NUDGES - 1 : Math.max(n, lead && lead.id !== doer?.id ? 1 : NUDGES - 1) };
}

/** What is known of it, so that the one who is reminded does not have to look for it. */
function stands(c: Card): string {
  const f = c.flow, latest = f?.revisions?.at(-1), no = latest ? f?.reviews?.[latest.no]?.decisions.filter((d) => !d.pass) ?? [] : [];
  return [
    ...(f?.clash && f.clash.no === latest?.no ? [`Revision ${latest.no} was approved, but could not be merged: others changed the same places in ${f.clash.files.slice(0, 20).join(", ")}. The next worker finds both in its copy, with the conflicts marked.`] : []),
    ...(f?.asks && f.asks.no === latest?.no ? [asksText(f.asks.list)] : []),
    ...no.map((d) => `${d.by.name} asked for this on revision ${latest!.no}:\n${d.text.slice(0, 1200)}`),
    ...(f?.report ? [`The last worker ${f.report.state === "error" ? "failed" : f.report.state === "stopped" ? "was stopped" : "ended without a revision"}. Its report:\n${f.report.text.slice(0, 1200)}`] : []),
  ].join("\n\n");
}
const DO: Record<Next["kind"], (c: Card) => string> = {
  wait: (c) => `That card never ends. If the work still makes sense, take it off with chat.board {"id": "${c.id}", "after": the others or "none"}; if not, cancel this one too.`,
  run: () => "", approve: () => "", assign: () => "",
  start: (c) => `Start it now with work.start {"card": "${c.id}", "task"}.`,
  work: (c) => `Go on now with work.start {"card": "${c.id}", "task"}, or finish the card if there is nothing left to do.`,
  changes: (c) => `Fix it now with work.start {"card": "${c.id}", "task": all that has to change}, or say what you see differently.`,
  review: (c) => `Read it with work.look {"card": "${c.id}"} and decide now with work.review {"card": "${c.id}", "pass", "text"}.`,
  merge: (c) => c.flow?.closing || c.flow?.merging?.pr ? `Doroko could not do that by itself. Try again with work.merge {"card": "${c.id}"}; if it needs the person, tell them what to do.` : `Merge it now with work.merge {"card": "${c.id}"}. Changes of the person that are in the way are theirs: never touch them.`,
  finish: (c) => `Look it over with work.look {"card": "${c.id}"}, set the card to done and tell the channel in a line what is new, beginning with "CHANNEL:".`,
};
function words(c: Card, x: { to: Actor; next: Next; n: number }): string {
  const mine = x.next.who.some((w) => w.id === x.to.id), known = stands(c), out = mine ? [] : x.next.who.flatMap((w) => { const at = desks.outUntil(w.id); return at ? [`${w.name} until ${clockAt(at)}`] : []; }), head = `${x.next.kind === "start" && !x.n && c.after?.length ? `#${c.id} "${c.title}" can start: ${c.after.map((y) => "#" + y).join(", ")} ${c.after.length === 1 ? "is" : "are"} done` : `#${c.id} "${c.title}" stands still`}. ${x.next.text}.${out.length ? ` Out of usage: ${out.join(", ")}. Give it to somebody else, unless it can wait.` : ""}${known ? `\n\n${known}` : ""}\n\n`;
  if (spent(c, x.next)) return `${head}[This went round too often, so start nothing. Tell the person in one or two lines what keeps failing and what they have to decide, beginning with "CHANNEL:".]`;
  if (x.n >= NUDGES - 1) return `${head}[It was brought up before and nothing came of it. ${mine ? DO[x.next.kind](c) + " If you cannot, t" : "If you can get it going, do. Otherwise t"}ell the person in one or two lines what is in the way and what you need from them, beginning with "CHANNEL:". You are not reminded again.]`;
  if (mine) return `${head}[You are next. ${DO[x.next.kind](c)} If something is in the way, say here in a line what, and @name whoever can help. If the person said to wait with this, answer (no reply).]`;
  return `${head}[You coordinate this channel. Find out here what is in the way: @name ${x.next.who[0]?.name ?? "somebody"} with a clear next step, or give the card to somebody else. If the person said to wait with this, answer (no reply).]`;
}
/** When somebody was last seen at work. Right after that they are left alone for a moment: they may go on by themselves. */
const seen = new Map<string, number>();
/** Who is at work, in any channel or chat: they write an answer, or a worker of theirs runs. They come to the rest when that is done. */
function atWork(now: number): Set<string> {
  const busy = new Set<string>();
  for (const t of threads.values()) {
    if (t.branch) continue;
    for (const p of desks.presenceOf(t)) if (p.status === "working") busy.add(p.id);
    if (isChannel(t)) for (const c of t.board ?? []) if (c.flow?.active && (c.flow.active.until ? c.flow.active.until - now < WAIT.out : now - c.at < WAIT.lost)) busy.add(c.flow.active.by.id);
  }
  for (const p of personas.all()) { const at = desks.outUntil(p.id); if (at > now && at - now < WAIT.out) busy.add(p.id); else if (at) busy.delete(p.id); }
  busy.delete(HOST);
  for (const id of busy) seen.set(id, now);
  for (const [id, at] of seen) if (now - at < WAIT.start) busy.add(id); else seen.delete(id);
  return busy;
}
function mark(t: Thread, c: Card, next: Next, n: number, now: number) { (c.flow ??= {}).nudged = { step: stepOf(c, next), n, at: now }; t.rev++; chat.kit.save(t); notify(t.ws, "chat"); }

export function followUp(logger: Logger, now = Date.now()) {
  if (!agentPolicy().enabled || ownerPolicy().readOnly || !personas.enabled()) return;
  const called = new Set<string>(), busy = atWork(now);
  for (const t of threads.values()) {
    if (!isChannel(t) || t.branch || isPaused(t) || !t.board?.length) continue;
    const loose: Card[] = [];
    for (const c of t.board) {
      let x = due(t, c, now);
      if (!x) continue;
      const out = desks.outUntil(x.to.id), lead = leadOf(t);
      if (out - now >= WAIT.out) { // no use in calling somebody who cannot answer for that long
        if (!lead || lead.id === x.to.id || desks.outUntil(lead.id)) continue;
        x = { ...x, to: lead, n: Math.max(1, x.n) };
      }
      if (x.next.kind === "assign") { loose.push(c); continue; }
      if (x.next.who.some((w) => busy.has(w.id))) continue; // whoever is next is at something else: that is no standstill to bring up with anybody
      if (!x.to.id) { mark(t, c, x.next, x.n ? NUDGES : onward(logger, t, c, "Doroko").length ? 0 : 1, now); continue; } // nobody left to ask: it is marked on the board
      if (busy.has(x.to.id) || called.has(x.to.id)) continue; // one thing at a time, and not while they work
      called.add(x.to.id);
      mark(t, c, x.next, x.n + 1, now);
      hand(logger, t, c, x.to, "Doroko", words(c, x));
    }
    const lead = leadOf(t);
    if (!lead || !loose.length || busy.has(lead.id) || called.has(lead.id)) continue;
    called.add(lead.id);
    const some = loose.slice(0, 10);
    for (const c of some) mark(t, c, nextStep(c, rulesOf(t), t.board)!, NUDGES, now);
    try {
      desks.call(logger, t, lead.id, { from: "Doroko", said: "", prompt: `Nobody has ${some.length === 1 ? "this card" : "these cards"} yet:\n${some.map((c) => `- #${c.id} ${c.title}${c.note ? ` (${c.note.replace(/\s+/g, " ").slice(0, 160)})` : ""}`).join("\n")}\n\n[You coordinate this channel. Give each to whoever fits best (chat.board {"id", "who"}) and tell them here in one message with their @name what to begin with. What is meant for later stays as it is. If none is for now, answer (no reply).]` });
    } catch (e) { logger.warn(`channel ${t.id}: the coordinator was not called: ${(e as Error).message}`); }
  }
}
/** The person wants it to go on now: whoever is next is called again, from the beginning. */
handoff.nudge = (logger, t, c) => {
  resume(logger, t);
  const next = nextStep(c, rulesOf(t), t.board); if (!next) return false;
  delete c.flow?.nudged;
  if (next.kind === "review" && !next.who.length) return onward(logger, t, c, "Doroko").length > 0;
  const to = next.who.find((x) => x.id !== YOU && member(t, x.id)) ?? leadOf(t);
  if (!to) return false;
  const text = next.kind === "review" ? reviewCall(c) : words(c, { to, next, n: 0 });
  if (!hand(logger, t, c, to, "Doroko", `The person wants this to go on now.\n\n${text}`)) return false;
  mark(t, c, next, 1, Date.now());
  return true;
};
