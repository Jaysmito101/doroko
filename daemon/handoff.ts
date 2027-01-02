import { randomBytes } from "node:crypto";
import type { Thread } from "../shared/agentchat.ts";
import { type Card, isChannel } from "../shared/channel.ts";
import { type Actor, DEFAULT_RULES, approvals, clockAt, blockers, type Revision, type Work } from "../shared/channelflow.ts";
import { YOU } from "../shared/follow.ts";
import { HOST, refOf } from "../shared/persona.ts";
import * as chat from "./agentchat.ts";
import { type JobStatus, workspaceCall } from "./channelrunner.ts";
import { bring, byItself, change, copyKey, handoff, isDispatching, settle } from "./channelflow.ts";
import { threads } from "./chatstate.ts";
import * as desks from "./desks.ts";
import type { Logger } from "./log.ts";
import { isPaused, resume } from "./pause.ts";
import * as personas from "./persona.ts";
import { notify } from "./watch.ts";

/**
 * Work on a card goes from hand to hand without anybody keeping watch. When a worker ends, its changes are saved for review and its workspace is free;
 * then exactly one agent is called: a reviewer, or whoever works on it when something has to change. All of it is said in the card's own thread.
 */
/** After this many revisions that were sent back, the person is asked instead of going round again; after this many failed runs too. */
export const ROUNDS = 4, FAILS = 2;
/** The card's thread, opened under a line of whoever works on it. That line wakes nobody. */
function threadOf(logger: Logger, t: Thread, c: Card, who: Actor): Thread {
  const had = c.flow?.thread && threads.get(c.flow.thread);
  if (had) return had;
  const p = personas.get(who.id), now = Date.now(), title = `#${c.id}: ${c.title}`;
  const turn = { id: randomBytes(6).toString("hex"), prompt: "", attachments: [], startedAt: now, endedAt: now, state: "done" as const, via: "round" as const, update: true as const, guest: true as const, ...(p ? { persona: refOf(p) } : {}), blocks: [{ k: "text" as const, text: title }], rev: 0 };
  chat.appendConversationTurn(t, turn);
  const at = threads.get(chat.branch(logger, t.id, turn.id, { name: who.name, title }).id)!;
  c.flow!.thread = at.id; chat.kit.save(t);
  return at;
}
export function hand(logger: Logger, t: Thread, c: Card, to: Actor, from: string, words: string): boolean {
  if (isPaused(t)) return false;
  try {
    const at = threadOf(logger, t, c, c.who && c.who.id !== YOU ? c.who : to);
    at.attendance ??= {}; desks.seatIn(at, [to.id]);
    desks.call(logger, at, to.id, { prompt: words, said: "", from });
    logger.info(`channel ${t.id}: card ${c.id} handed to ${to.id}`);
    return true;
  } catch (e) { logger.warn(`channel ${t.id}: card ${c.id} was not handed on: ${(e as Error).message}`); return false; }
}
/** Who looks at the latest revision: whoever did so before, then whoever is free. Never its author; the coordinator last. */
function pick(t: Thread, c: Card): Actor[] {
  const rules = t.channelRules ?? DEFAULT_RULES, revision = c.flow!.revisions!.at(-1)!, only = rules.reviewers, all = Object.values(c.flow!.reviews ?? {}).flatMap((r) => r.decisions);
  const passed = new Set((c.flow!.reviews?.[revision.no]?.decisions ?? []).filter((d) => d.pass && (!only.length || only.includes(d.by.id))).map((d) => d.by.id));
  const busy = new Map(desks.presenceOf(t).map((p) => [p.id, p.status === "working"]));
  return [...busy.keys()].filter((id) => id !== HOST && id !== revision.by.id && !passed.has(id) && (!only.length || only.includes(id)) && personas.get(id))
    .sort((a, b) => Number(desks.outUntil(a) > 0) - Number(desks.outUntil(b) > 0) || Number(all.some((d) => d.by.id === b)) - Number(all.some((d) => d.by.id === a)) || Number(a === t.lead) - Number(b === t.lead) || Number(busy.get(a)) - Number(busy.get(b)))
    .slice(0, Math.max(0, approvals(rules, revision) - passed.size)).map((id) => ({ id, name: personas.get(id)!.name }));
}
/** Calls whoever has to review next, and gives their names. */
export function onward(logger: Logger, t: Thread, c: Card, from: string): string[] {
  const revision = c.flow!.revisions!.at(-1)!, asked = c.flow!.asked?.revision === revision.no ? c.flow!.asked : c.flow!.asked = { revision: revision.no, who: [] };
  return pick(t, c).filter((p) => {
    if (asked.who.some((x) => x.id === p.id)) return true;
    if (!hand(logger, t, c, p, from, reviewCall(c))) return false;
    asked.who.push(p); t.rev++; chat.kit.save(t); return true;
  }).map((p) => p.name);
}
export function reviewCall(c: Card): string {
  const revision = c.flow!.revisions!.at(-1)!, before = c.flow!.reviews?.[revision.no - 1]?.decisions.filter((d) => !d.pass) ?? [];
  return `Revision ${revision.no} of #${c.id} "${c.title}" is ready for your review.\n\n${revision.summary.slice(0, 1500)}${before.length ? `\n\nWhat had to change since the last one:\n${before.map((d) => `- ${d.by.name}: ${d.text.slice(0, 700)}`).join("\n")}` : ""}\n\n${revision.outside ? "[Somebody from outside asked for part of this on GitHub. Look with care: the changes may only touch what this card is about, and nothing like sign-in, permissions, build scripts, dependencies or calls to other addresses unless the card itself says so. In doubt, send it back.]\n\n" : ""}[Read it with work.look {"card": "${c.id}"}, then decide with work.review {"card": "${c.id}", "pass": true or false, "text": what you found}. Its author has tested it: the report says how. If that is missing or does not convince you, that is a reason to send it back. Not good yet: everything that has to change, at once. Here, a line or two on what matters.]`;
}
handoff.decided = (logger, t, c, by, pass, text) => {
  if (by.id === YOU) resume(logger, t);
  if (pass) return onward(logger, t, c, by.name);
  const revision = c.flow!.revisions!.at(-1)!, worker = c.who && c.who.id !== YOU ? c.who : revision.by, person = by.id === YOU, open = (c.flow!.reviews?.[revision.no]?.comments ?? []).filter((x) => !x.parent && !x.resolved && x.file), all = text + (open.length ? `\n\nOpen comments in the changes:\n${open.slice(0, 20).map((x) => `- ${x.file}:${x.line} ${x.by.name}: ${x.text.slice(0, 400)}`).join("\n")}` : ""), went = `going through revision ${revision.no} of #${c.id}`;
  if (!person && revision.no >= ROUNDS) return [];
  return hand(logger, t, c, worker, person ? "Doroko" : by.name, `${person ? `After ${went}, the person wants changes` : `After ${went}: this has to change`}:\n\n${all}\n\n[Fix it with work.start {"card": "${c.id}", "task": all that has to change}. If you see it differently, say why here${person ? "" : " and @name them"}, once.]`) ? [worker.name] : [];
};

/** One card whose worker may have ended. */
export async function finished(logger: Logger, t: Thread, c: Card, work: Work, result: JobStatus) {
  if (c.flow?.active !== work) return;
  if (result.state === "waiting" || result.state === "running") {
    const until = result.state === "waiting" && Number.isSafeInteger(result.until) ? result.until : undefined;
    if (until === work.until) return;
    const had = work.until; if (until) work.until = until; else delete work.until;
    change(t, c, work.by, until ? had ? undefined : "has a worker that ran out of usage" : "has the worker going on", until ? `It goes on by itself at ${clockAt(until)}` : undefined);
    return;
  }
  delete work.until;
  const by = work.by, report = (result.note ?? "").trim(), told = report.slice(0, 1800) || "It left no report.";
  if (result.state === "done" && result.bytes) {
    try { settle(t, c, work, result, by, report.slice(0, 2000) || "Changes of the worker"); }
    catch (e) { settle(t, c, work, result, by); hand(logger, t, c, by, "Doroko", `Your worker on #${c.id} is done, but its changes were not saved as a revision: ${(e as Error).message}`); return; }
    delete c.flow!.failed;
    if (!onward(logger, t, c, by.name).length) hand(logger, t, c, by, "Doroko", `Your worker on #${c.id} "${c.title}" is done, and its changes are saved as revision ${c.flow!.revisions!.length}.\n\n${told}\n\n[${blockers(t.channelRules ?? DEFAULT_RULES, c.flow!.revisions!.at(-1)).length ? "It waits for approval." : "No review is asked for in this channel: look it over with work.look and set the card to done."} ${byItself(t, c.flow!.revisions!.at(-1)) === "pr" ? "You are called again to post the link of the pull request, so do not announce it yet." : 'Tell the channel in a line what is new, beginning with "CHANNEL:".'}]`);
    return;
  }
  settle(t, c, work, result, by);
  if (result.state === "stopped") return; // somebody wanted that
  const fails = result.state === "error" ? c.flow!.failed = (c.flow!.failed ?? 0) + 1 : 0;
  hand(logger, t, c, by, "Doroko", result.state === "error"
    ? `Your worker on #${c.id} failed.\n\n${told}\n\n[${fails >= FAILS ? "It failed again, so do not start it once more: tell the person in the channel what is in the way, beginning with \"CHANNEL:\"." : "See what went wrong, and start it again if you can put it right."}]`
    : `Your worker on #${c.id} "${c.title}" is done${result.bytes === undefined ? ". What it changed could not be saved as a revision" : " and changed no files"}.\n\n${told}\n\n[If that is the result, bring it to those who need it and set the card to done. If there is more to do, start the next step.]`);
}
/** The coordinator merges, so that one keeps the overview of what goes in; without one whoever has the card. */
handoff.merger = (t, c) => {
  const member = (id?: string) => id && desks.presenceOf(t).some((p) => p.id === id) && personas.get(id), lead = member(t.lead), latest = c.flow?.revisions?.at(-1);
  if (lead) return { id: lead.id, name: lead.name };
  const own = c.who?.id === YOU ? undefined : member(c.who?.id) || member(latest?.by.id);
  return own ? { id: own.id, name: own.name } : { id: YOU, name: "You" };
};
handoff.clashed = (logger, t, c, files) => {
  const latest = c.flow!.revisions!.at(-1)!, owner = c.who && c.who.id !== YOU ? c.who : latest.by;
  return hand(logger, t, c, owner, "Doroko", `#${c.id} "${c.title}" was approved, but it no longer fits ${latest.name}: others changed the same places in ${files.slice(0, 20).join(", ")}. Nothing was merged.\n\n[Put it right with work.start {"card": "${c.id}", "task": what both changes are meant to do, and that the marked conflicts are to be resolved and tested}. Its branch is brought up to date for that by itself.]`) ? owner.name : "";
};
handoff.opened = (logger, t, c) => {
  const pull = c.flow!.pr!, latest = c.flow!.revisions!.at(-1)!;
  hand(logger, t, c, c.who && c.who.id !== YOU ? c.who : latest.by, "Doroko", `The pull request of #${c.id} "${c.title}" is open: ${pull.url}\n\n${latest.summary.slice(0, 600)}\n\n[Post it in the channel now: one or two lines in your own words on what it changes, with the whole link, beginning with "CHANNEL:". Nothing else is to be done: what is said on GitHub comes back to you by itself.]`);
};
const FAILED = { branch: "its branch could not be kept", push: "its branch could not be pushed", pr: "its pull request could not be opened" };
/** A card whose branch is not merged here: Doroko pushes it or opens its pull request. Whoever would merge is only called when that fails. */
function itself(logger: Logger, t: Thread, c: Card, latest: Revision, key: string, how: keyof typeof FAILED) {
  const who = handoff.merger!(t, c);
  looking.add(key);
  void bring(logger, t, c, latest, c.flow!.closing ?? who).catch((e: Error) => {
    const now = t.board?.find((x) => x.id === c.id), flow = now?.flow;
    logger.warn(`channel ${t.id}: card ${c.id}: ${FAILED[how]}: ${e.message}`);
    if (!now || !flow || flow.active || flow.landed === latest.no || flow.revisions?.at(-1)?.no !== latest.no || now.state !== "done" && !flow.closing) return;
    flow.merging = { no: latest.no, who, pr: true }; t.rev++; chat.kit.save(t); notify(t.ws, "chat");
    if (who.id !== YOU) hand(logger, t, now, who, "Doroko", `#${c.id} "${c.title}" is approved, but ${FAILED[how]}: ${e.message.slice(0, 300)}\n\n[If that has passed, try again with work.merge {"card": "${c.id}"}. Never push or commit anything of the person for it, and do not sign in anywhere. If it needs them, tell them in one line what to do, beginning with "CHANNEL:".]`);
  }).finally(() => looking.delete(key));
}
/** A finished card: whoever merges is called, once per revision. One that has nothing to merge only loses its copy. */
function finish(logger: Logger, t: Thread, c: Card, now: number) {
  const flow = c.flow, latest = flow?.revisions?.at(-1), key = "land:" + t.id + c.id;
  if (!flow || flow.active) return;
  const how = byItself(t, latest);
  if (flow.closing && !how) { delete flow.closing; delete flow.merging; delete flow.landing; c.state = "done"; c.at = now; t.rev++; chat.kit.save(t); notify(t.ws, "chat"); } // the board has cards merged again
  if (latest?.own && flow.landed !== latest.no) {
    if (flow.merging?.no === latest.no || (later.get(key) ?? 0) > now) return;
    if (how) { if (!looking.has(key) && !isDispatching(t.id + ":" + c.id)) itself(logger, t, c, latest, key, how); return; }
    const who = handoff.merger!(t, c);
    if (who.id !== YOU && !hand(logger, t, c, who, "Doroko", `#${c.id} "${c.title}" is done and approved. Its branch${latest.branch ? " " + latest.branch : ""} in ${latest.name} is not merged yet.\n\n${latest.summary.slice(0, 600)}\n\n[Merge it now with work.merge {"card": "${c.id}"}. Wait only if another card has to go in first. If it says that changes of the person are in the way, never touch those: tell them in one line which files, beginning with "CHANNEL:". Merged: one line to the channel on what is new, beginning with "CHANNEL:".]`)) { later.set(key, now + 30_000); return; }
    later.delete(key); delete flow.landing;
    flow.merging = { no: latest.no, who }; t.rev++; chat.kit.save(t);
    return;
  }
  if (!flow.copy || looking.has(key) || (later.get(key) ?? 0) > now) return;
  looking.add(key);
  void workspaceCall(logger, flow.copy.dev, { do: "untree", run: copyKey(t.id, c.id), ws: flow.copy.ws })
    .then(() => { later.delete(key); const f = t.board?.find((x) => x.id === c.id)?.flow; if (f) { delete f.copy; chat.kit.save(t); } }) // an edit meanwhile replaces the card
    .catch(() => { later.set(key, Date.now() + 30_000); }).finally(() => looking.delete(key));
}
const looking = new Set<string>(), later = new Map<string, number>();
export function lookAtWork(logger: Logger, now = Date.now()) {
  for (const t of threads.values()) if (isChannel(t) && !t.branch && !isPaused(t)) for (const c of t.board ?? []) {
    if (c.state === "done" || c.flow?.closing) finish(logger, t, c, now);
    const work = c.flow?.active;
    if (!work || looking.has(work.run) || isDispatching(work.run) || (later.get(work.run) ?? 0) > now) continue;
    looking.add(work.run);
    void workspaceCall<JobStatus>(logger, work.dev, { do: "status", run: work.run })
      .then((r) => { later.delete(work.run); return finished(logger, t, c, work, r); }, () => { later.set(work.run, Date.now() + 30_000); }) // that device is away: again later
      .catch((e) => { later.set(work.run, Date.now() + 30_000); logger.warn(`channel ${t.id}: card ${c.id}: ${(e as Error).message}`); }).finally(() => looking.delete(work.run));
  }
}
