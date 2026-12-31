import { randomBytes } from "node:crypto";
import type { Thread } from "../shared/agentchat.ts";
import { type Card, isChannel } from "../shared/channel.ts";
import { type Actor, DEFAULT_RULES, blockers, type Work } from "../shared/channelflow.ts";
import { YOU } from "../shared/follow.ts";
import { HOST, refOf } from "../shared/persona.ts";
import * as chat from "./agentchat.ts";
import { type JobStatus, workspaceCall } from "./channelrunner.ts";
import { handoff, isDispatching, settle } from "./channelflow.ts";
import { threads } from "./chatstate.ts";
import * as desks from "./desks.ts";
import type { Logger } from "./log.ts";
import { isPaused, resume } from "./pause.ts";
import * as personas from "./persona.ts";

/**
 * Work on a card goes from hand to hand without anybody keeping watch. When a worker ends, its changes are saved for review and its workspace is free;
 * then exactly one agent is called: a reviewer, a tester, or whoever works on it when something has to change. All of it is said in the card's own thread.
 */
/** After this many revisions that were sent back, the person is asked instead of going round again; after this many failed runs too. */
const ROUNDS = 4, FAILS = 2;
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
function hand(logger: Logger, t: Thread, c: Card, to: Actor, from: string, words: string): boolean {
  if (isPaused(t)) return false;
  try {
    const at = threadOf(logger, t, c, c.who && c.who.id !== YOU ? c.who : to);
    at.attendance ??= {}; desks.seatIn(at, [to.id]);
    desks.call(logger, at, to.id, { prompt: words, said: "", from });
    logger.info(`channel ${t.id}: card ${c.id} handed to ${to.id}`);
    return true;
  } catch (e) { logger.warn(`channel ${t.id}: card ${c.id} was not handed on: ${(e as Error).message}`); return false; }
}
/** Who looks at the latest revision: whoever did so before, then whoever is free. Never its author. */
function pick(t: Thread, c: Card, kind: "review" | "qa"): Actor[] {
  const rules = t.channelRules ?? DEFAULT_RULES, revision = c.flow!.revisions!.at(-1)!, only = kind === "qa" ? rules.testers : rules.reviewers, all = Object.values(c.flow!.reviews ?? {}).flatMap((r) => r.decisions);
  const passed = new Set((c.flow!.reviews?.[revision.no]?.decisions ?? []).filter((d) => d.kind === kind && d.pass && (!only.length || only.includes(d.by.id))).map((d) => d.by.id));
  const busy = new Map(desks.presenceOf(t).map((p) => [p.id, p.status === "working"]));
  return [...busy.keys()].filter((id) => id !== HOST && id !== revision.by.id && !passed.has(id) && (!only.length || only.includes(id)) && personas.get(id))
    .sort((a, b) => Number(all.some((d) => d.by.id === b && d.kind === kind)) - Number(all.some((d) => d.by.id === a && d.kind === kind)) || Number(busy.get(a)) - Number(busy.get(b)))
    .slice(0, Math.max(0, rules[kind === "qa" ? "qa" : "reviews"] - passed.size)).map((id) => ({ id, name: personas.get(id)!.name }));
}
/** Calls whoever has to look next, and gives their names. */
function onward(logger: Logger, t: Thread, c: Card, from: string): string[] {
  const revision = c.flow!.revisions!.at(-1)!, review = pick(t, c, "review"), asked = c.flow!.asked?.revision === revision.no ? c.flow!.asked : c.flow!.asked = { revision: revision.no, who: [] };
  const once = (kind: "review" | "qa", p: Actor, words: string) => { const key = kind + ":" + p.id; if (asked.who.includes(key)) return true; if (!hand(logger, t, c, p, from, words)) return false; asked.who.push(key); return true; };
  if (review.length) return review.filter((p) => once("review", p, `Revision ${revision.no} of #${c.id} "${c.title}" is ready for your review.\n\n${revision.summary.slice(0, 1500)}\n\n[Read it with work.look {"card": "${c.id}"}, then decide with work.review {"card": "${c.id}", "pass": true or false, "text": what you found}. Not good yet: everything that has to change, at once. Here, a line or two on what matters.]`)).map((p) => p.name);
  const open = blockers(t.channelRules ?? DEFAULT_RULES, revision, c.flow!.reviews?.[revision.no]);
  if (open.some((x) => /review approval/.test(x)) || !open.some((x) => /QA pass/.test(x))) return [];
  return pick(t, c, "qa").filter((p) => once("qa", p, `Revision ${revision.no} of #${c.id} "${c.title}" passed review. Please test it.\n\n${revision.summary.slice(0, 1000)}\n\n[Run it with work.start {"card": "${c.id}", "tests": ${revision.no}, "task": what to test}. You are called when that run ends.]`)).map((p) => p.name);
}
handoff.decided = (logger, t, c, by, kind, pass, text) => {
  if (by.id === YOU) resume(logger, t);
  if (pass) return onward(logger, t, c, by.name);
  const revision = c.flow!.revisions!.at(-1)!, worker = revision.by, person = by.id === YOU, went = `${kind === "qa" ? "testing" : "going through"} revision ${revision.no} of #${c.id}`;
  if (!person && revision.no >= ROUNDS) return [];
  return hand(logger, t, c, worker, person ? "Doroko" : by.name, `${person ? `After ${went}, the person wants changes` : `After ${went}: this has to change`}:\n\n${text}\n\n[Fix it with work.start {"card": "${c.id}", "task": all that has to change}. If you see it differently, say why here${person ? "" : " and @name them"}, once.]`) ? [worker.name] : [];
};

/** One card whose worker may have ended. */
export async function finished(logger: Logger, t: Thread, c: Card, work: Work, result: JobStatus) {
  if (result.state === "waiting" || result.state === "running" || c.flow?.active !== work) return;
  const by = work.by, report = (result.note ?? "").trim(), told = report.slice(0, 1800) || "It left no report.";
  if (result.state === "done" && !work.qa && result.bytes) {
    try { settle(t, c, work, result, by, report.slice(0, 2000) || "Changes of the worker"); }
    catch (e) { settle(t, c, work, result, by); hand(logger, t, c, by, "Doroko", `Your worker on #${c.id} is done, but its changes were not saved as a revision: ${(e as Error).message}`); return; }
    delete c.flow!.failed;
    if (!onward(logger, t, c, by.name).length) hand(logger, t, c, by, "Doroko", `Your worker on #${c.id} "${c.title}" is done, and its changes are saved as revision ${c.flow!.revisions!.length}.\n\n${told}\n\n[${blockers(t.channelRules ?? DEFAULT_RULES, c.flow!.revisions!.at(-1)).length ? "It waits for approval." : "No review is asked for in this channel: look it over with work.look and set the card to done."} Tell the channel in a line what is new, beginning with "CHANNEL:".]`);
    return;
  }
  settle(t, c, work, result, by);
  if (result.state === "stopped") return; // somebody wanted that
  if (work.qa && result.state === "done") { hand(logger, t, c, by, "Doroko", `Your test run of #${c.id}, revision ${work.qa}, is done.\n\n${told}\n\n[Decide with work.review {"card": "${c.id}", "tested": true, "pass": true or false, "text": what you saw}.]`); return; }
  const fails = result.state === "error" ? c.flow!.failed = (c.flow!.failed ?? 0) + 1 : 0;
  hand(logger, t, c, by, "Doroko", result.state === "error"
    ? `Your worker on #${c.id} failed.\n\n${told}\n\n[${fails >= FAILS ? "It failed again, so do not start it once more: tell the person in the channel what is in the way, beginning with \"CHANNEL:\"." : "See what went wrong, and start it again if you can put it right."}]`
    : `Your worker on #${c.id} "${c.title}" is done${result.bytes === undefined ? ". What it changed could not be saved as a revision" : " and changed no files"}.\n\n${told}\n\n[If that is the result, bring it to those who need it and set the card to done. If there is more to do, start the next step.]`);
}
const looking = new Set<string>(), later = new Map<string, number>();
export function lookAtWork(logger: Logger, now = Date.now()) {
  for (const t of threads.values()) if (isChannel(t) && !t.branch && !isPaused(t)) for (const c of t.board ?? []) {
    const work = c.flow?.active;
    if (!work || looking.has(work.run) || isDispatching(work.run) || (later.get(work.run) ?? 0) > now) continue;
    looking.add(work.run);
    void workspaceCall<JobStatus>(logger, work.dev, { do: "status", run: work.run })
      .then((r) => { later.delete(work.run); return finished(logger, t, c, work, r); }, () => { later.set(work.run, Date.now() + 30_000); }) // that device is away: again later
      .catch((e) => { later.set(work.run, Date.now() + 30_000); logger.warn(`channel ${t.id}: card ${c.id}: ${(e as Error).message}`); }).finally(() => looking.delete(work.run));
  }
}
