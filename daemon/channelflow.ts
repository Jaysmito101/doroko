import { randomBytes } from "node:crypto";
import type { Thread } from "../shared/agentchat.ts";
import { boardText, isChannel, type Card, type ChannelWorkspace } from "../shared/channel.ts";
import { blockers, DEFAULT_RULES, FLOW, type Actor, type Coding, type FlowInput, type Review, type Revision, type Work } from "../shared/channelflow.ts";
import { allPolls } from "./polls.ts";
import { YOU } from "../shared/follow.ts";
import type { CarryResult } from "../shared/carry.ts";
import { kit, setCard } from "./agentchat.ts";
import { channelStatus } from "./channelwork.ts";
import { workspaceCall, type JobStatus, type PatchChunk } from "./channelrunner.ts";
import { loadConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import { notify } from "./watch.ts";
import { ownerPolicy } from "./policy.ts";

const hex = () => randomBytes(8).toString("hex");
const dispatching = new Set<string>();

function cardOf(t: Thread, id: string) {
  const card = t.board?.find((c) => c.id === id);
  if (!card) throw new Error("Card not found");
  return card;
}
function workspace(t: Thread, dev: string, ws: string): ChannelWorkspace {
  const link = t.channelWorkspaces?.find((w) => w.dev === dev && w.ws === ws);
  if (!link) throw new Error("Choose a workspace linked to this channel");
  return link;
}
/** The workspace that was meant: the only one, or one by its id or name. */
function choose(t: Thread, a: { dev?: string; ws?: string }, last?: { dev: string; ws: string }): ChannelWorkspace {
  const links = t.channelWorkspaces ?? [], q = a.ws?.trim().toLowerCase();
  if (a.dev && a.ws) return workspace(t, a.dev, a.ws);
  const named = q ? links.filter((w) => w.ws === a.ws || w.name.toLowerCase() === q || (w.name + " on " + w.device).toLowerCase() === q) : last ? links.filter((w) => w.dev === last.dev && w.ws === last.ws) : [];
  const hit = named.length === 1 ? named[0] : !q && links.length === 1 ? links[0] : undefined;
  if (hit) return hit;
  throw new Error(links.length ? "Say which workspace: " + links.map((w) => JSON.stringify(w.name + " on " + w.device)).join(", ") : "No workspace is linked to this channel yet: ask the person to link one");
}
function detail(t: Thread, c: Card, by?: Actor, focus?: number, offset = 0) {
  const revision = c.flow?.revisions?.at(-1);
  const rules = t.channelRules ?? DEFAULT_RULES;
  const issues = blockers(rules, revision, revision && c.flow?.reviews?.[revision.no]);
  if (!by || by.id === YOU) return { card: c, rules, blockers: issues };
  const chosen = focus ?? revision?.no, review = chosen ? c.flow?.reviews?.[chosen] : undefined;
  const comments = review?.comments.slice(offset, offset + 3) ?? [];
  return {
    card: c.id, title: c.title, note: c.note, state: c.state, who: c.who, work: c.flow?.active, blockers: issues,
    revisions: (c.flow?.revisions ?? []).map(({ no, by, head, summary, bytes }) => ({ no, by: by.name, head, summary: summary.slice(0, 90), bytes })),
    review: chosen && { revision: chosen, comments, decisions: review?.decisions.slice(-8).map((d) => ({ ...d, text: d.text.slice(0, 120) })),
      next: offset + comments.length < (review?.comments.length ?? 0) ? offset + comments.length : null },
  };
}
/** Long comments are cut: an answer to another device has little room. */
const short = (d: ReturnType<typeof detail>) => "review" in d && d.review ? { ...d, review: { ...d.review, comments: d.review.comments.map((x) => ({ ...x, text: x.text.slice(0, 600) })) } } : d;
function change(t: Thread, c: Card, by: Actor, what: string, text?: string) {
  c.at = Date.now();
  const log = [...(c.log ?? []), { at: c.at, by, what, ...(text ? { text: text.slice(0, 200) } : {}) }];
  c.log = log.length > 60 ? [log[0]!, ...log.slice(-59)] : log;
  t.rev++;
  kit.save(t);
  notify(t.ws, "chat");
}
function allowed(t: Thread, by: Actor, kind: "review" | "qa", revision: Revision) {
  if (by.id === YOU && kind === "review") return;
  const list = kind === "qa" ? t.channelRules?.testers : t.channelRules?.reviewers;
  if (by.id === revision.by.id || (list?.length && !list.includes(by.id))) throw new Error("This revision needs someone else in the configured role");
}

/** A run is over: its changes become a revision (`summary`), and the workspace is free again. */
export function settle(t: Thread, c: Card, work: Work, result: JobStatus, by: Actor, summary?: string) {
  const flow = c.flow!;
  if (summary !== undefined) {
    if (work.qa) throw new Error("Record the QA result against the tested revision");
    if (!result.base || !result.head || !result.bytes) throw new Error("This run has no saved Git changes to publish. Use release and record its result on the card.");
    const revisions = flow.revisions ??= [];
    if (revisions.length >= FLOW.revisions) throw new Error("This card has reached its revision limit");
    revisions.push({ ...work, thread: result.thread, no: revisions.length + 1, at: Date.now(), summary, base: result.base, head: result.head, bytes: result.bytes, files: result.files ?? [] });
    c.state = "review";
  }
  if (work.qa && result.state === "done") flow.qaRuns = [...(flow.qaRuns ?? []).filter((r) => r.revision !== work.qa || r.by !== work.by.id), { revision: work.qa, by: work.by.id, thread: result.thread, at: Date.now() }].slice(-100);
  delete flow.active;
  change(t, c, by, summary !== undefined ? "published a revision" : "released the workspace", summary);
}
/** After a verdict the card moves on by itself: back to whoever works on it, to the next one who has to look, or to Done. Gives what the one who decided does next. */
function decided(logger: Logger, t: Thread, c: Card, by: Actor, kind: "review" | "qa", pass: boolean, text: string): string {
  const revision = c.flow!.revisions!.at(-1)!, rules = t.channelRules ?? DEFAULT_RULES, open = blockers(rules, revision, c.flow!.reviews?.[revision.no]);
  if (!open.length && c.flow!.active) return "Approved. A worker is still running on this card, so it is not done yet.";
  if (!open.length) { c.state = "done"; change(t, c, by, "finished it"); return "Nothing is missing any more: the card is done. Tell the channel in one line what is new, beginning with \"CHANNEL:\"."; }
  const to = handoff.decided?.(logger, t, c, by, kind, pass, text) ?? [];
  if (to.length) return `${to.join(" and ")} ${to.length === 1 ? "has" : "have"} been called to go on with it. Add nothing, or a line if there is more to say.`;
  if (pass && open.every((x) => x === "Needs your approval")) return "Only the person's approval is missing. Tell them so in one line, beginning with \"CHANNEL:\": what is new, and that it waits for them.";
  return by.id === YOU ? "" : "Nobody was called: " + open.join(". ") + ". Say in one line what is missing and @name whoever can do it.";
}
/** Who is next, and calling them (handoff.ts, which needs the agents). */
export const handoff: { decided?: (logger: Logger, t: Thread, c: Card, by: Actor, kind: "review" | "qa", pass: boolean, text: string) => string[] } = {};
export const isDispatching = (run: string) => dispatching.has(run);

async function start(logger: Logger, t: Thread, card: Card, a: Extract<FlowInput, { action: "start" }>, by: Actor, coding?: Coding) {
  if (!coding || by.id === YOU) throw new Error("Assign the card to an agent to start work");
  if (card.state === "done") throw new Error("Reopen the card before starting work");
  const latest = card.flow?.revisions?.at(-1);
  if (a.qa) {
    if (latest?.no !== a.qa) throw new Error("Choose the current revision for QA");
    allowed(t, by, "qa", latest);
  } else if (card.who && card.who.id !== by.id) {
    throw new Error("This card is assigned to " + card.who.name);
  }
  const target = choose(t, a, card.flow?.active ?? latest);
  const flow = card.flow ??= {};
  const current = flow.active;
  if (current && (current.dev !== target.dev || current.ws !== target.ws || current.by.id !== by.id || current.qa !== a.qa)) {
    throw new Error("This card already has work assigned in " + current.name);
  }
  const run = current?.run ?? hex();
  if (dispatching.has(run)) return { state: "waiting", note: "The workspace is responding to the previous request" };
  const { name, device, ws, dev } = target;
  const work: Work = current ?? { run, name, device, ws, dev, by, ...(a.qa ? { qa: a.qa } : {}) };
  if (!current) {
    flow.active = work;
    if (!a.qa) { card.who = by; card.state = "doing"; }
    else card.state = "qa";
    change(t, card, by, "claimed " + name + " on " + device);
  }
  dispatching.add(run);
  try {
    const result = work.thread
      ? await workspaceCall<JobStatus>(logger, dev, { do: "status", run })
      : await workspaceCall<JobStatus>(logger, dev, { do: "start", run, ws, coding, by, card: { id: card.id, title: card.title }, ...(a.qa && latest ? { verify: latest.run } : latest && latest.dev === dev && latest.ws === ws ? { previous: latest.run } : {}), text: (a.qa ? "Test channel revision " + a.qa + ". Report commands, outcomes and any failures. Leave project files unchanged.\n" : "Channel task. Report changes and tests when done.\n") + ("Card #" + card.id + ": " + card.title + "\n" + (card.note ?? "") + "\n\n" + a.text) });
    if (result.thread && work.thread !== result.thread) {
      work.thread = result.thread;
      change(t, card, by, "started work in " + name + " on " + device);
    }
    return { ...result, work, card: card.id, next: "It works by itself from here. Do not wait or check on it: when it ends, Doroko saves its changes for review and calls whoever is next. Say in a line what you started, and finish." };
  } finally { dispatching.delete(run); }
}

/** All card mutations happen on the channel's hosting daemon. The target daemon owns execution and the saved patch. */
export async function channelFlow(logger: Logger, t: Thread, a: FlowInput, by: Actor, coding?: Coding) {
  if (!isChannel(t) || t.branch) throw new Error("Open this on the channel");
  if (ownerPolicy().readOnly && !["skill", "look", "detail", "status", "diff"].includes(a.action)) throw new Error("This device is read-only");
  if (a.action === "skill") {
    const links = t.channelWorkspaces ?? [];
    const workspaces = links.length ? await channelStatus(links, loadConfig().deviceId) : [];
    return {
      channel: t.title, topic: t.topic, rules: t.channelRules ?? DEFAULT_RULES, workspaces,
      board: boardText(t.board ?? [], { done: 5, note: 100, max: 3200 }),
      working: (t.board ?? []).flatMap((c) => c.flow?.active ? [{ card: c.id, ...c.flow.active }] : []).slice(0, 15),
      notes: (t.shared ?? []).slice(0, 10).map((n) => ({ id: n.id, title: n.title })), moreNotes: Math.max(0, (t.shared?.length ?? 0) - 10),
      openPolls: allPolls(t).filter((x) => !x.poll.closedAt).slice(0, 5).map(({ poll }) => ({ id: poll.id, question: poll.question.slice(0, 150), votes: poll.votes.length })),
      tools: [
        "work.start {title, task} for something new, {card, task} for a card. The worker sees nothing of this channel. A busy workspace queues it. You are not needed while it works.",
        "What follows happens by itself: changes become a revision, a reviewer is called, then a tester when the rules want one, and the card is done. If something is wrong, it comes back to whoever did it.",
        "work.look {card}: everything on a card, with the changes to review. work.review {card, pass, text}: your verdict; with tested: true after a test run (work.start with tests: the revision).",
        "work.tell {card, text}: something for your worker while it runs. work.stop {card}: end it. work.share {card, revision, workspace}: bring a revision to another linked workspace.",
        "chat.poll: the preferred way to vote on anything. chat.notes: decisions and facts to keep. chat.board: the cards. chat.asset: a card's files. chat.threads: the threads.",
      ],
    };
  }
  if (a.action === "start" && !a.card) {
    if (!coding || by.id === YOU) throw new Error("Assign the card to an agent to start work");
    choose(t, a); // before a card is made for nothing
    const had = new Set(t.board?.map((x) => x.id));
    a = { ...a, card: setCard(t, { title: a.title!, who: by, state: "doing" }, by).find((x) => !had.has(x.id))!.id };
  }
  const c = cardOf(t, a.card!);
  if (a.action === "detail") return detail(t, c, by, a.revision, a.offset);
  if (a.action === "start") return start(logger, t, c, a, by, coding);
  const work = c.flow?.active;
  if (a.action === "status") {
    if (!work) return { state: "idle" };
    const { files: _, ...status } = await workspaceCall<JobStatus>(logger, work.dev, { do: "status", run: work.run });
    return status;
  }
  if (a.action === "look") {
    const latest = c.flow?.revisions?.at(-1), told = <T>(p: Promise<T>) => p.catch((e: Error) => ({ unavailable: e.message }));
    const worker = work && a.offset === 0 ? await told(workspaceCall<JobStatus>(logger, work.dev, { do: "status", run: work.run })) : undefined;
    const patch = latest ? await told(workspaceCall<PatchChunk>(logger, latest.dev, { do: "patch", run: latest.run, offset: a.offset })) : undefined;
    return { ...(a.offset === 0 ? short(detail(t, c, by)) : {}), ...(worker ? { worker: "note" in worker ? { state: worker.state, report: worker.note?.slice(0, 1500) } : worker } : {}),
      ...(patch ? { changes: "data" in patch ? { revision: latest!.no, text: Buffer.from(patch.data, "base64").toString("utf8"), next: patch.next } : patch } : {}) };
  }
  if (a.action === "stop") {
    if (!work) return { state: "ended", note: `Nothing is running on #${c.id}: its last worker has already ended. There is nothing to stop.` };
    if (by.id !== YOU && work.by.id !== by.id) throw new Error(`This is ${work.by.name}'s worker: ask ${work.by.name} to stop it, or the person can`);
    const status = await workspaceCall<JobStatus>(logger, work.dev, { do: "stop", run: work.run });
    change(t, c, by, "asked to stop the worker");
    return status;
  }
  if (a.action === "tell") {
    if (!work) throw new Error(`Nothing is running on #${c.id}: its last worker has already ended. work.look shows what came of it, work.start goes on`);
    if (by.id !== YOU && work.by.id !== by.id) throw new Error(`This is ${work.by.name}'s worker: only ${work.by.name} or the person can tell it something`);
    const sent = await workspaceCall<{ state: string; note: string }>(logger, work.dev, { do: "tell", run: work.run, by: by.id === YOU ? "The person" : by.name.slice(0, 80), text: a.text });
    change(t, c, by, "told the worker", a.text);
    return sent;
  }
  if (a.action === "release" || a.action === "publish") {
    if (!work || (work.by.id !== by.id && by.id !== YOU)) throw new Error("Only the worker or the person can release or publish this work");
    if (dispatching.has(work.run)) throw new Error("Wait for the workspace to answer first");
    const result = await workspaceCall<JobStatus>(logger, work.dev, { do: "status", run: work.run });
    if (c.flow?.active !== work) throw new Error("The workspace claim changed while checking it");
    if (result.state === "running") throw new Error("The worker is still running");
    if (a.action === "release" && result.state === "waiting") {
      const stopped = await workspaceCall<JobStatus>(logger, work.dev, { do: "stop", run: work.run });
      if (stopped.state === "running") throw new Error("The worker started while cancelling and is stopping. Release it after it exits.");
      if (c.flow?.active !== work) throw new Error("The workspace claim changed while cancelling");
    }
    settle(t, c, work, result, by, a.action === "publish" ? a.text : undefined);
    return detail(t, c, by);
  }
  if (!("revision" in a) && a.action !== "review" && a.action !== "qa") throw new Error("Unknown card action");
  const at = a.revision ?? c.flow?.revisions?.at(-1)?.no, revision = c.flow?.revisions?.find((r) => r.no === at);
  if (!revision) throw new Error("Revision not found");
  if (a.action === "diff") return { ...await workspaceCall<PatchChunk>(logger, revision.dev, { do: "patch", run: revision.run, offset: a.offset }) };
  if (a.action === "share") {
    const target = workspace(t, a.dev, a.ws);
    if (target.dev === revision.dev && target.ws === revision.ws) throw new Error("The changes are already in the source workspace");
    const transferred = await workspaceCall<CarryResult>(logger, a.dev, { do: "apply", run: revision.run, ws: a.ws, source: revision.dev, ...(a.transfer === "branch" ? { branch: true } : {}) });
    change(t, c, by, transferred.conflicts.length ? "shared with conflicts" : "shared a revision", "Revision " + revision.no + " to " + target.name + " on " + target.device);
    return transferred;
  }
  const reviews = c.flow!.reviews ??= {};
  const review: Review = reviews[at!] ??= { decisions: [], comments: [] };
  if (a.action === "comment") {
    if (review.comments.length >= FLOW.comments) throw new Error("This revision has reached its comment limit");
    if (a.parent && !review.comments.some((x) => x.id === a.parent && !x.parent)) throw new Error("Comment thread not found");
    if (a.file && !revision.files.includes(a.file)) throw new Error("File is not part of this revision");
    const { text, file, side, line, parent } = a;
    review.comments.push({ id: hex(), by, at: Date.now(), text, file, side, line, parent });
    change(t, c, by, "commented on revision " + at);
  } else if (a.action === "resolve") {
    const comment = review.comments.find((x) => x.id === a.comment && !x.parent);
    if (!comment) throw new Error("Comment thread not found");
    if (by.id !== YOU && by.id !== comment.by.id && by.id !== revision.by.id) throw new Error("Only a participant in the review or the person can resolve this");
    comment.resolved = a.resolved;
    change(t, c, by, a.resolved ? "resolved a review thread" : "reopened a review thread");
  } else if (a.action === "review" || a.action === "qa") {
    if (c.state === "done") throw new Error("Reopen the card before changing its approvals");
    if (c.flow?.revisions?.at(-1)?.no !== at) throw new Error("Review or test the current revision");
    allowed(t, by, a.action, revision);
    if (work && a.action === "qa") throw new Error("Your test run is not over yet: you are called when it ends");
    if (a.action === "qa" && a.pass && by.id !== YOU && !c.flow?.qaRuns?.some((r) => r.revision === at && r.by === by.id)) {
      throw new Error("Run QA on this exact revision and release the run before recording a pass");
    }
    review.decisions = review.decisions.filter((x) => x.by.id !== by.id || x.kind !== a.action);
    review.decisions.push({ by, at: Date.now(), kind: a.action, pass: a.pass, text: a.text });
    if (!a.pass) c.state = "doing";
    else if (a.action === "qa" || !blockers({ ...(t.channelRules ?? DEFAULT_RULES), qa: 0 }, revision, review).length && (t.channelRules?.qa ?? 0) > 0) c.state = "qa";
    change(t, c, by, a.action === "review" ? a.pass ? "approved the revision" : "requested changes" : a.pass ? "passed QA" : "failed QA", a.text);
    return { ...detail(t, c, by), next: decided(logger, t, c, by, a.action, a.pass, a.text) };
  }
  return detail(t, c, by);
}

export function checkCardFlow(t: Thread, c: Card | undefined, next: { state?: Card["state"]; who?: Actor | null; remove?: true }, by?: Actor) {
  if (c?.flow?.active && (next.remove || next.who !== undefined && next.who?.id !== c.who?.id || next.state && next.state !== c.state)) {
    throw new Error("Release the workspace claim before moving, reassigning or deleting this card: a worker is on it, which ends by itself or with stop");
  }
  if (next.state !== "done" || c?.state === "done" || by?.id === YOU) return; // the person decides when it is done
  const latest = c?.flow?.revisions?.at(-1), reasons = blockers(t.channelRules ?? DEFAULT_RULES, latest, latest && c?.flow?.reviews?.[latest.no]);
  if (reasons.length) throw new Error(reasons.join(". "));
}
