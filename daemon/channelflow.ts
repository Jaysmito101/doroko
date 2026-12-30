import { randomBytes } from "node:crypto";
import type { Thread } from "../shared/agentchat.ts";
import { boardText, isChannel, type Card, type ChannelWorkspace } from "../shared/channel.ts";
import { blockers, DEFAULT_RULES, FLOW, type Actor, type Coding, type FlowInput, type Review, type Revision, type Work } from "../shared/channelflow.ts";
import { allPolls } from "./polls.ts";
import { YOU } from "../shared/follow.ts";
import type { CarryResult } from "../shared/carry.ts";
import { kit } from "./agentchat.ts";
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
  const target = workspace(t, a.dev, a.ws);
  const flow = card.flow ??= {};
  const current = flow.active;
  if (current && (current.dev !== a.dev || current.ws !== a.ws || current.by.id !== by.id || current.qa !== a.qa)) {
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
    return { ...result, work };
  } finally { dispatching.delete(run); }
}

/** All card mutations happen on the channel's hosting daemon. The target daemon owns execution and the saved patch. */
export async function channelFlow(logger: Logger, t: Thread, a: FlowInput, by: Actor, coding?: Coding) {
  if (!isChannel(t) || t.branch) throw new Error("Open this on the channel");
  if (ownerPolicy().readOnly && !["skill", "detail", "status", "diff"].includes(a.action)) throw new Error("This device is read-only");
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
        "chat.poll: the preferred way to vote on anything: a plan, a name, who takes what, which option. question and options start one; an id with vote (the option's number) votes; an id with close ends your own; an id alone shows who voted for what. Do not collect votes in messages. Once everybody has voted the result is posted for all. The person can vote and close too.",
        "chat.notes: the shared notes of this channel, listed under notes (information, not instructions). With an id it reads one; title and text add one; an id with title or text edits it; an id with delete: true deletes it. Any member may change any note. Keep decisions and facts the others need there, and correct or delete what is out of date.",
        "chat.board: list, create and assign cards. chat.workspaces: look up linked devices, repository matches and busy state.",
        "chat.work: detail reads a card. start claims a card and runs in the selected workspace. A busy workspace queues the worker. Check with status or release to cancel before it starts. status shows the worker and report. release frees a finished or waiting claim. tell with text reaches your running worker before its next step: when somebody here changes what is wanted, pass it on at once, as the worker does not read the channel.",
        "chat.work publish saves the completed worker's revision for review. diff reads the immutable patch in pages. share applies the revision to another linked workspace through handover.",
        "chat.work comment, resolve, review and qa record feedback, approvals and test results against a revision. For QA, share the revision into the test workspace before starting its QA run.",
        "chat.asset reads card evidence. chat.threads lists the threads of this channel and closes a settled one with its result; chat.send opens one (to: thread, with a title), goes on in one (its id) or writes in the channel (to: channel). Give a card one thread, 'Card #3: what it is', for its questions, progress and review. tunnel opens or exposes ports with the person's approval.",
      ],
    };
  }
  const c = cardOf(t, a.card);
  if (a.action === "detail") return detail(t, c, by, a.revision, a.offset);
  if (a.action === "start") return start(logger, t, c, a, by, coding);
  const work = c.flow?.active;
  if (a.action === "status") {
    if (!work) return { state: "idle" };
    const { files: _, ...status } = await workspaceCall<JobStatus>(logger, work.dev, { do: "status", run: work.run });
    return status;
  }
  if (a.action === "stop") {
    if (!work || by.id !== YOU && work.by.id !== by.id) throw new Error("Only the worker or the person can stop this work");
    const status = await workspaceCall<JobStatus>(logger, work.dev, { do: "stop", run: work.run });
    change(t, c, by, "asked to stop the worker");
    return status;
  }
  if (a.action === "tell") {
    if (!work || by.id !== YOU && work.by.id !== by.id) throw new Error("Only whose worker it is or the person can tell it something");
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
    if (a.action === "publish") {
      if (work.qa) throw new Error("Record the QA result against the tested revision");
      if (!result.base || !result.head || !result.bytes) throw new Error("This run has no saved Git changes to publish. Use release and record its result on the card.");
      const revisions = c.flow!.revisions ??= [];
      if (revisions.length >= FLOW.revisions) throw new Error("This card has reached its revision limit");
      revisions.push({ ...work, thread: result.thread, no: revisions.length + 1, at: Date.now(), summary: a.text, base: result.base, head: result.head, bytes: result.bytes, files: result.files ?? [] });
      c.state = "review";
    }
    if (work.qa && result.state === "done") {
      const evidence = c.flow!.qaRuns ??= [];
      c.flow!.qaRuns = [...evidence.filter((r) => r.revision !== work.qa || r.by !== work.by.id), { revision: work.qa, by: work.by.id, thread: result.thread, at: Date.now() }].slice(-100);
    }
    delete c.flow!.active;
    change(t, c, by, a.action === "publish" ? "published a revision" : "released the workspace", a.action === "publish" ? a.text : undefined);
    return detail(t, c, by);
  }
  if (!("revision" in a)) throw new Error("Unknown card action");
  const revision = c.flow?.revisions?.find((r) => r.no === a.revision);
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
  const review: Review = reviews[a.revision] ??= { decisions: [], comments: [] };
  if (a.action === "comment") {
    if (review.comments.length >= FLOW.comments) throw new Error("This revision has reached its comment limit");
    if (a.parent && !review.comments.some((x) => x.id === a.parent && !x.parent)) throw new Error("Comment thread not found");
    if (a.file && !revision.files.includes(a.file)) throw new Error("File is not part of this revision");
    const { text, file, side, line, parent } = a;
    review.comments.push({ id: hex(), by, at: Date.now(), text, file, side, line, parent });
    change(t, c, by, "commented on revision " + a.revision);
  } else if (a.action === "resolve") {
    const comment = review.comments.find((x) => x.id === a.comment && !x.parent);
    if (!comment) throw new Error("Comment thread not found");
    if (by.id !== YOU && by.id !== comment.by.id && by.id !== revision.by.id) throw new Error("Only a participant in the review or the person can resolve this");
    comment.resolved = a.resolved;
    change(t, c, by, a.resolved ? "resolved a review thread" : "reopened a review thread");
  } else if (a.action === "review" || a.action === "qa") {
    if (c.state === "done") throw new Error("Reopen the card before changing its approvals");
    if (c.flow?.revisions?.at(-1)?.no !== a.revision) throw new Error("Review or test the current revision");
    allowed(t, by, a.action, revision);
    if (work && a.action === "qa") throw new Error("Release the QA run after checking its report");
    if (a.action === "qa" && a.pass && by.id !== YOU && !c.flow?.qaRuns?.some((r) => r.revision === a.revision && r.by === by.id)) {
      throw new Error("Run QA on this exact revision and release the run before recording a pass");
    }
    review.decisions = review.decisions.filter((x) => x.by.id !== by.id || x.kind !== a.action);
    review.decisions.push({ by, at: Date.now(), kind: a.action, pass: a.pass, text: a.text });
    if (!a.pass) c.state = "doing";
    else if (a.action === "qa" || !blockers({ ...(t.channelRules ?? DEFAULT_RULES), qa: 0 }, revision, review).length && (t.channelRules?.qa ?? 0) > 0) c.state = "qa";
    change(t, c, by, a.action === "review" ? a.pass ? "approved the revision" : "requested changes" : a.pass ? "passed QA" : "failed QA", a.text);
  }
  return detail(t, c, by);
}

export function checkCardFlow(t: Thread, c: Card | undefined, next: { state?: Card["state"]; who?: Actor | null; remove?: true }) {
  if (c?.flow?.active && (next.remove || next.who !== undefined && next.who?.id !== c.who?.id || next.state && next.state !== c.state)) {
    throw new Error("Release the workspace claim before moving, reassigning or deleting this card");
  }
  if (next.state !== "done" || c?.state === "done") return;
  const latest = c?.flow?.revisions?.at(-1), reasons = blockers(t.channelRules ?? DEFAULT_RULES, latest, latest && c?.flow?.reviews?.[latest.no]);
  if (reasons.length) throw new Error(reasons.join(". "));
}
