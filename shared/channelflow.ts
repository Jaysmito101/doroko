import { AGENT_IDS } from "./calendar.ts";
import type { ChannelWorkspace } from "./channel.ts";
import { YOU } from "./follow.ts";

export const FLOW = { revisions: 20, comments: 100, text: 2000, asks: 3600, patch: 512 * 1024, chunk: 6 * 1024 } as const;
export type Actor = { id: string; name: string };
/** What happens with the branch of a card that is done. merge: whoever merges here brings it into the branch it started from. The others Doroko does itself
 *  (daemon/cardtrees.ts), and nothing is merged: the branch stays on the device, is pushed, or becomes a pull request on GitHub. */
export const FINISHES = ["merge", "branch", "push", "pr"] as const;
export type Finish = (typeof FINISHES)[number];
export type Rules = { reviews: number; owner: boolean; reviewers: string[]; /** Left out: merge. */ finish?: Exclude<Finish, "merge">; /** Who is heard on its pull requests. bots: review bots too. team: nobody without write access to the repository. */ bots?: true; team?: true };
export const DEFAULT_RULES: Rules = { reviews: 0, owner: false, reviewers: [] };
export type Work = Pick<ChannelWorkspace, "dev" | "ws" | "name" | "device"> & { run: string; by: Actor; thread?: string; /** Its plan's usage ran out: it goes on by itself then. */ until?: number };
/** A time of day, with the day when that is not soon. */
export const clockAt = (at: number, now = Date.now()) => new Date(at).toLocaleString([], { ...(at - now > 20 * 3600_000 ? { weekday: "short" as const } : {}), hour: "2-digit", minute: "2-digit" });
export type Revision = Work & { no: number; at: number; summary: string; base: string; head: string; bytes: number; files: string[]; /** People without write access on GitHub asked for some of it, so somebody has to look at it. */ outside?: true; /** Made in the card's own copy, on this branch: it goes into the project when the card is done. */ own?: true; branch?: string };
export type Comment = { id: string; by: Actor; at: number; text: string; file?: string; line?: number; side?: "before" | "after"; parent?: string; resolved?: boolean };
export type Decision = { by: Actor; at: number; pass: boolean; text: string };
export type Review = { comments: Comment[]; decisions: Decision[] };
export type CardFlow = { active?: Work; revisions?: Revision[]; reviews?: Record<number, Review>; /** The thread its work is talked over in. */ thread?: string; /** Runs that failed in a row. */ failed?: number; /** Who has been called to look at a revision, so that nobody is called twice. */ asked?: { revision: number; who: Actor[] };
  /** What the last worker said when it ended without a revision. */ report?: { at: number; by: Actor; state: "done" | "stopped" | "error"; text: string };
  /** Where the card's own copy is, while there is one. */ copy?: { dev: string; ws: string };
  /** The revision that was merged, or whose branch went where the board says. */ landed?: number; /** Why the latest could not be yet. */ landing?: string; /** Who was called to merge it, or to see why Doroko could not do it itself (`pr`). */ merging?: { no: number; who: Actor; pr?: true };
  /** Its pull request, and the revision in it. `token`: what was said there last and is taken up; `round`: how often it came back; `held`: comments that were left out. */
  pr?: { no: number; number: number; url: string; end?: "merged" | "closed"; token?: string; round?: number; held?: number; /** Why it cannot be watched. */ why?: string };
  /** What is asked for there on revision `no`, until the next one is in. */ asks?: { token: string; no: number; list: PullAsk[] }; /** Its branch was left unmerged: where it is, and the revision on it. */ left?: { no: number; branch: string; remote?: string };
  /** Who finished it: it is done as soon as Doroko has pushed its branch or opened its pull request. */ closing?: Actor;
  /** The revision that did not fit the workspace any more, and where. */ clash?: { no: number; files: string[] };
  /** How often somebody was reminded of the step it is at (daemon/followup.ts). */ nudged?: { step: string; n: number; at: number } };
export type PullAsk = { n: number; /** Their name on GitHub. */ by: string; file?: string; line?: number; /** Of people without write access: as the check put it (daemon/cardreview.ts). */ text: string; outside?: true };
export type PullNews = { state?: "open" | "merged" | "closed"; /** Files that clash with newer changes. */ conflicts?: string[]; asks?: { token: string; list: PullAsk[] }; /** Left out. */ held?: number; why?: string; /** There is more to know in a moment. */ looking?: true };
/** The pull request with the latest revision, while it is not merged: the card waits for that in Review. */
export const openPull = (f?: CardFlow) => f?.pr && f.pr.no === f.landed && f.landed === f.revisions?.at(-1)?.no && f.pr.end !== "merged" ? f.pr : undefined;
export const PULL_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d{1,10}$/;
export type Coding = { agent: string; model?: string; effort?: string };

/** Reviews it needs: at least one when somebody from outside asked for the changes. */
export const approvals = (rules: Rules, r?: Revision) => Math.max(rules.reviews, r?.outside && !rules.owner ? 1 : 0);
export function blockers(rules: Rules, revision?: Revision, review?: Review): string[] {
  const out: string[] = [], decisions = review?.decisions ?? [];
  const accepted = decisions.filter((d) => d.by.id !== revision?.by.id && (!rules.reviewers.length || rules.reviewers.includes(d.by.id)) && d.pass).length;
  const need = approvals(rules, revision);
  if (accepted < need && !(rules.reviews < need && decisions.some((d) => d.by.id === YOU && d.pass))) out.push("Needs " + need + " review approval(s)");
  if (rules.owner && !decisions.some((d) => d.by.id === YOU && d.pass)) out.push("Needs your approval");
  if (decisions.some((d) => !d.pass)) out.push("Changes requested");
  return out;
}

/** What has to happen next on a card, and who does it. The board, the agents' notes and the reminders all go by this. */
export type Next = { kind: "run" | "assign" | "start" | "work" | "changes" | "review" | "approve" | "finish" | "merge" | "wait"; who: Actor[]; text: string; /** Of a merge: how, when it is not merged here. */ by?: Rules["finish"] };
type Stands = { state: string; who?: Actor; flow?: CardFlow; after?: string[] };
/** The cards this one waits for that are not finished, or not merged yet: a new worker would not have their changes. */
export function waitsFor<C extends Stands & { id: string }>(c: Stands, board: readonly C[]): C[] {
  return (c.after ?? []).flatMap((id) => board.find((x) => x.id === id) ?? []).filter((x) => { const r = x.flow?.revisions?.at(-1); return x.state !== "done" || !!r?.own && x.flow!.landed !== r.no; });
}
const names = (l: Actor[]) => l.map((x) => x.name).join(" and ");
const MAKING = { branch: ["Its branch is not ready", "Keeping its branch"], push: ["Not pushed yet", "Pushing its branch"], pr: ["No pull request yet", "Opening the pull request"] } as const;
/** Done, but not merged yet; or finished, and its branch is not where it belongs yet. */
function merger(c: Stands, latest: Revision, by: Rules["finish"]): Next {
  const { merging, landing } = c.flow!, who = merging?.no === latest.no ? merging.who : undefined;
  if (by) return { kind: "merge", who: who ? [who] : [], text: landing ? `${MAKING[by][0]}: ${landing}` : MAKING[by][1], by };
  return { kind: "merge", who: who ? [who] : [], text: landing ? `Not merged: ${landing}` : !who ? "To be merged" : who.id === YOU ? "Yours to merge" : `${who.name} merges it` };
}
export function nextStep(c: Stands, rules: Rules, /** For what it waits for. */ board: readonly (Stands & { id: string })[] = []): Next | undefined {
  const flow = c.flow, latest = flow?.revisions?.at(-1);
  if (c.state === "cancelled") return undefined;
  if (latest?.own && flow!.landed !== latest.no && (c.state === "done" || flow!.closing && !flow!.active)) return merger(c, latest, rules.finish);
  if (c.state === "done") return undefined;
  const decisions = latest ? flow?.reviews?.[latest.no]?.decisions ?? [] : [], owner = c.who ?? latest?.by, mine = owner?.id === YOU;
  if (flow?.active) return { kind: "run", who: [flow.active.by], text: flow.active.until ? `Out of usage: ${flow.active.by.name}'s worker goes on at ${clockAt(flow.active.until)}` : `${flow.active.by.name}'s worker is on it` };
  if (flow?.clash && flow.clash.no === latest?.no && owner) return { kind: "changes", who: [owner], text: `Clashes with newer changes in ${latest.name}: ${mine ? "your" : owner.name + "'s"} turn` };
  if (flow?.asks && flow.asks.no === latest?.no && c.state !== "review" && owner) return { kind: "changes", who: [owner], text: `${flow.asks.list.length === 1 ? "A comment" : flow.asks.list.length + " comments"} on GitHub: ${mine ? "your" : owner.name + "'s"} turn` };
  const pull = c.state === "review" ? openPull(flow) : undefined;
  if (pull?.end) return { kind: "approve", who: [{ id: YOU, name: "You" }], text: `Pull request #${pull.number} was closed without a merge: go on or cancel the card` };
  if (pull) return { kind: "wait", who: [], text: `Pull request #${pull.number} is open${pull.why ? `, but not watched: ${pull.why}` : ""}` };
  const against = decisions.filter((d) => !d.pass);
  if (against.length && owner) return { kind: "changes", who: [owner], text: `${names(against.map((d) => d.by))} asked for changes: ${mine ? "your" : owner.name + "'s"} turn` };
  if (c.state === "review" && latest) {
    const open = blockers(rules, latest, { comments: [], decisions });
    if (open.some((x) => /review approval/.test(x))) {
      const who = (flow?.asked?.revision === latest.no ? flow.asked.who : []).filter((x) => !decisions.some((d) => d.by.id === x.id));
      return { kind: "review", who, text: who.length ? `Waits for ${names(who)} to review it` : "Waits for a review" };
    }
    if (open.length) return { kind: "approve", who: [{ id: YOU, name: "You" }], text: "Waits for your approval" };
  }
  const before = !latest && c.state !== "review" ? waitsFor(c, board) : [], gone = before.filter((x) => x.state === "cancelled"), nos = (l: { id: string }[]) => l.map((x) => "#" + x.id).join(", ");
  if (gone.length) return { kind: "wait", who: owner ? [owner] : [], text: `Waits for ${nos(gone)}, which ${gone.length === 1 ? "was" : "were"} cancelled` };
  if (before.length) return { kind: "wait", who: [], text: `Waits for ${nos(before)}` };
  if (!owner) return { kind: "assign", who: [], text: "Nobody has it yet" };
  if (c.state === "review") return { kind: "finish", who: [owner], text: `Ready: ${mine ? "you close" : owner.name + " closes"} it` };
  return c.state === "todo" ? { kind: "start", who: [owner], text: mine ? "Yours to start" : `${owner.name} starts it` } : { kind: "work", who: [owner], text: mine ? "You are on it" : `${owner.name} has it, no worker is running` };
}
/** After this many reminders at the same step only the person can help. */
export const NUDGES = 3;
export const stuck = (c: Stands, next = nextStep(c, DEFAULT_RULES)): boolean => !!next && c.flow?.nudged?.step === stepOf(c, next) && c.flow.nudged.n >= NUDGES;
export const stepOf = (c: Stands, next: Next) => [next.kind, c.flow?.revisions?.length ?? 0, next.kind === "review" ? "" : next.who[0]?.id ?? ""].join(":");

const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const id = (x: unknown, size = 64): x is string => typeof x === "string" && x.length <= size && /^[A-Za-z0-9_-]+$/.test(x);
const hex = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{16}$/.test(x);
const text = (x: unknown, max: number = FLOW.text): x is string => typeof x === "string" && !!x.trim() && x.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(x);
const int = (x: unknown, max: number): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max;
export function flowRules(v: unknown): Rules | null {
  if (!obj(v)) return null;
  const { reviews, owner, reviewers, finish, bots, team } = v;
  if (bots !== undefined && bots !== true || team !== undefined && team !== true) return null;
  if (finish !== undefined && !(FINISHES as readonly unknown[]).includes(finish)) return null;
  const ids = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 30 && x.every(hex);
  return int(reviews, 30) && typeof owner === "boolean" && ids(reviewers) ? { reviews, owner, reviewers: [...new Set(reviewers)], ...(finish && finish !== "merge" ? { finish: finish as Rules["finish"] } : {}), ...(bots ? { bots: true as const } : {}), ...(team ? { team: true as const } : {}) } : null;
}

export type FlowInput =
  | { action: "skill" }
  | { action: "detail"; card: string; revision?: number; offset?: number }
  /** nudge: the person has whoever is next called again, now. */
  /** merge: what was approved goes where the board says: into the branch the card started from, a branch that stays, or a pull request. */
  | { action: "status" | "stop" | "release" | "nudge" | "merge"; card: string }
  /** Without a card its title makes one. `ws`: an id, or a name when `dev` is left out; neither is needed when one workspace is linked. */
  | { action: "start"; card?: string; title?: string; dev?: string; ws?: string; text: string }
  /** An agent reads all of a card at once: its state, its worker, and the changes of the latest revision from `offset` on. */
  | { action: "look"; card: string; offset: number }
  | { action: "publish" | "tell"; card: string; text: string }
  | { action: "diff"; card: string; revision: number; offset: number }
  | { action: "share"; card: string; revision: number; dev: string; ws: string; transfer?: "branch" }
  | { action: "comment"; card: string; revision: number; text: string; file?: string; line?: number; side?: "before" | "after"; parent?: string }
  | { action: "resolve"; card: string; revision: number; comment: string; resolved: boolean }
  | { action: "review"; card: string; /** Left out: the latest. */ revision?: number; pass: boolean; text: string };

export function flowInput(v: unknown): FlowInput | null {
  if (!obj(v)) return null;
  const { action, card, revision, dev, ws, file, line, side, parent, comment, resolved, pass, offset } = v, message = v.text;
  if (action === "skill") return { action };
  if (action === "start") {
    if (card !== undefined && (typeof card !== "string" || !/^[1-9]\d{0,8}$/.test(card)) || card === undefined && !text(v.title, 140)) return null;
    if (dev !== undefined && (!id(dev) || !id(ws, 32)) || ws !== undefined && !text(ws, 100) || !text(message)) return null;
    return { action, ...(card === undefined ? { title: (v.title as string).trim() } : { card: card as string }), ...(dev === undefined ? {} : { dev: dev as string }), ...(ws === undefined ? {} : { ws: ws as string }), text: message };
  }
  if (typeof card !== "string" || !/^[1-9]\d{0,8}$/.test(card)) return null;
  if (action === "detail") {
    if (revision !== undefined && (!int(revision, FLOW.revisions) || !revision) || offset !== undefined && !int(offset, FLOW.comments)) return null;
    return { action, card, ...(typeof revision === "number" ? { revision } : {}), ...(typeof offset === "number" ? { offset } : {}) };
  }
  if (action === "status" || action === "stop" || action === "release" || action === "nudge" || action === "merge") return { action, card };
  if (action === "publish" || action === "tell") return text(message) ? { action, card, text: message } : null;
  if (action === "look") return int(offset ?? 0, FLOW.patch) ? { action, card, offset: (offset ?? 0) as number } : null;
  if (action === "review" && revision === undefined) return typeof pass === "boolean" && text(message) ? { action, card, pass, text: message } : null;
  if (!int(revision, FLOW.revisions) || !revision) return null;
  if (action === "diff") return int(offset, FLOW.patch) ? { action, card, revision, offset } : null;
  if (action === "share") return id(dev) && id(ws, 32) && (v.transfer === undefined || v.transfer === "branch")
    ? { action, card, revision, dev, ws, ...(v.transfer ? { transfer: v.transfer } : {}) } : null;
  if (action === "review") return typeof pass === "boolean" && text(message) ? { action, card, revision, pass, text: message } : null;
  if (action === "resolve") return hex(comment) && typeof resolved === "boolean" ? { action, card, revision, comment, resolved } : null;
  if (action !== "comment" || !text(message)) return null;
  if (parent !== undefined) return hex(parent) ? { action, card, revision, parent, text: message } : null;
  if (!text(file, 1000) || !int(line, 10_000_000) || !line || (side !== "before" && side !== "after")) return null;
  return { action, card, revision, file, line, side, text: message };
}

export function flowCoding(v: unknown): Coding | null {
  if (!obj(v) || !(AGENT_IDS as readonly unknown[]).includes(v.agent)) return null;
  const { agent, model, effort } = v;
  if (model !== undefined && (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(model))) return null;
  if (effort !== undefined && !id(effort, 32)) return null;
  return { agent: agent as string, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

export type WorkspaceJob =
  | { do: "start"; run: string; ws: string; coding: Coding; text: string; previous?: string; /** Pictures of the card (ids), when it is kept on the same device. */ images?: string[]; /** The card's own copy to work in. */ tree?: string; /** Whose worker it is, and for which card. */ by?: Actor; card?: { id: string; title: string } }
  /** land: the changes of that run are merged, and the copy and its branch go. untree: only the copy; `run` is the copy. */
  | { do: "land"; run: string; /** "#12 Page the board" */ name?: string }
  /** pr: they become a pull request on GitHub; the copy goes. */
  | { do: "pr"; run: string; name: string; title: string; text: string }
  /** keep: their branch stays as it is; with `push` it goes to the remote of the workspace too. The copy goes. */
  | { do: "keep"; run: string; name: string; push?: true }
  /** pull: what is new on the pull request of that run. ack: this was taken up. answer: replies to the comments of a round. */
  | { do: "pull"; run: string; ack?: string; bots?: true; team?: true }
  | { do: "answer"; run: string; token: string; list: { n: number; text: string }[] }
  | { do: "untree"; run: string; ws: string }
  | { do: "status" | "stop"; run: string }
  | { do: "tell"; run: string; by: string; text: string }
  | { do: "patch"; run: string; offset: number }
  | { do: "apply"; run: string; ws: string; source: string; branch?: boolean }
  | { do: "offer"; run: string; keys: string[] }
  | { do: "drop"; run: string; branch: string };

/** What the other device says of a pull request. */
export function pullNews(v: unknown): PullNews {
  const o = obj(v) ? v : {}, short = (x: unknown, max: number): x is string => typeof x === "string" && !!x && x.length <= max && !/[\x00-\x1f\x7f]/.test(x), a = o.asks;
  const list = obj(a) && hex(a.token) && Array.isArray(a.list) && a.list.length <= 20 ? a.list.filter((x): x is PullAsk => obj(x) && int(x.n, 20) && !!x.n && short(x.by, 90) && text(x.text, 1000) && (x.file === undefined || short(x.file, 300)) && (x.line === undefined || int(x.line, 10_000_000)))
    .map(({ n, by, text, file, line, outside }) => ({ n, by, text, ...(file ? { file } : {}), ...(line ? { line } : {}), ...(outside ? { outside: true as const } : {}) })) : undefined;
  return { ...(o.state === "open" || o.state === "merged" || o.state === "closed" ? { state: o.state } : {}), ...(Array.isArray(o.conflicts) && o.conflicts.length ? { conflicts: o.conflicts.filter((x) => short(x, 1000)).slice(0, 50) } : {}), ...(list ? { asks: { token: (a as { token: string }).token, list } } : {}), ...(int(o.held, 1000) && o.held ? { held: o.held } : {}), ...(short(o.why, 300) ? { why: o.why } : {}), ...(o.looking === true ? { looking: true as const } : {}) };
}

function workerOf(by: unknown, card: unknown): { by: Actor; card: { id: string; title: string } } | null {
  if (!obj(by) || !obj(card) || !hex(by.id) || !text(by.name, 80) || !text(card.title, 140)) return null;
  if (typeof card.id !== "string" || !/^[1-9]\d{0,8}$/.test(card.id)) return null;
  return { by: { id: by.id, name: by.name }, card: { id: card.id, title: card.title } };
}

export function workspaceJob(v: unknown): WorkspaceJob | null {
  if (!obj(v) || !hex(v.run)) return null;
  const { run, ws, offset, source } = v;
  if (v.do === "status" || v.do === "stop") return { do: v.do, run };
  if (v.do === "land") return v.name === undefined || text(v.name, 160) ? { do: v.do, run, ...(v.name === undefined ? {} : { name: v.name as string }) } : null;
  if (v.do === "pr") return text(v.name, 160) && text(v.title, 140) && text(v.text, 4000) ? { do: v.do, run, name: v.name, title: v.title, text: v.text } : null;
  if (v.do === "keep") return text(v.name, 160) && (v.push === undefined || v.push === true) ? { do: v.do, run, name: v.name, ...(v.push ? { push: true } : {}) } : null;
  if (v.do === "pull") return (v.ack === undefined || hex(v.ack)) && (v.bots === undefined || v.bots === true) && (v.team === undefined || v.team === true) ? { do: v.do, run, ...(v.ack ? { ack: v.ack as string } : {}), ...(v.bots ? { bots: true } : {}), ...(v.team ? { team: true } : {}) } : null;
  if (v.do === "answer") return hex(v.token) && Array.isArray(v.list) && v.list.length <= 20 && v.list.every((x) => obj(x) && int(x.n, 20) && !!x.n && text(x.text, 500)) ? { do: v.do, run, token: v.token, list: v.list.map(({ n, text }) => ({ n, text })) } : null;
  if (v.do === "untree") return id(ws, 32) ? { do: v.do, run, ws } : null;
  if (v.do === "tell") return text(v.text) && text(v.by, 80) ? { do: v.do, run, by: v.by, text: v.text } : null;
  if (v.do === "patch" && int(offset, FLOW.patch)) return { do: v.do, run, offset };
  if (v.do === "apply" && id(ws, 32) && id(source)) return { do: v.do, run, ws, source, ...(v.branch === true ? { branch: true } : {}) };
  if (v.do === "offer" && Array.isArray(v.keys) && v.keys.length <= 50 && v.keys.every((k) => typeof k === "string" && /^[a-f0-9]{32}$/.test(k))) return { do: v.do, run, keys: v.keys };
  if (v.do === "drop" && typeof v.branch === "string" && /^doroko\/handover-[a-f0-9]{16}$/.test(v.branch)) return { do: v.do, run, branch: v.branch };
  if (v.do === "start" && id(ws, 32) && text(v.text, 8000)) {
    const coding = flowCoding(v.coding), worker = v.by === undefined && v.card === undefined ? {} : workerOf(v.by, v.card);
    if (coding && worker && (v.previous === undefined || hex(v.previous)) && (v.tree === undefined || hex(v.tree)) && (v.images === undefined || Array.isArray(v.images) && v.images.length <= 10 && v.images.every(hex))) return { do: v.do, run, ws, coding, text: v.text, ...worker, ...(typeof v.previous === "string" ? { previous: v.previous } : {}), ...(typeof v.tree === "string" ? { tree: v.tree } : {}), ...(v.images ? { images: v.images as string[] } : {}) };
  }
  return null;
}
