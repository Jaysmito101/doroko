import { AGENT_IDS } from "./calendar.ts";
import type { ChannelWorkspace } from "./channel.ts";
import { YOU } from "./follow.ts";

export const FLOW = { revisions: 20, comments: 100, text: 2000, patch: 512 * 1024, chunk: 6 * 1024 } as const;
export type Actor = { id: string; name: string };
export type Rules = { reviews: number; qa: number; owner: boolean; reviewers: string[]; testers: string[] };
export const DEFAULT_RULES: Rules = { reviews: 0, qa: 0, owner: false, reviewers: [], testers: [] };
export type Work = Pick<ChannelWorkspace, "dev" | "ws" | "name" | "device"> & { run: string; by: Actor; thread?: string; qa?: number };
export type Revision = Work & { no: number; at: number; summary: string; base: string; head: string; bytes: number; files: string[] };
export type Comment = { id: string; by: Actor; at: number; text: string; file?: string; line?: number; side?: "before" | "after"; parent?: string; resolved?: boolean };
export type Decision = { by: Actor; at: number; kind: "review" | "qa"; pass: boolean; text: string };
export type Review = { comments: Comment[]; decisions: Decision[] };
export type CardFlow = { qaRuns?: { revision: number; by: string; thread?: string; at: number }[]; active?: Work; revisions?: Revision[]; reviews?: Record<number, Review>; /** The thread its work is talked over in. */ thread?: string; /** Runs that failed in a row. */ failed?: number; /** Who has been called to look at a revision, so that nobody is called twice. */ asked?: { revision: number; who: string[] } };
export type Coding = { agent: string; model?: string; effort?: string };

export function blockers(rules: Rules, revision?: Revision, review?: Review): string[] {
  const out: string[] = [], decisions = review?.decisions ?? [];
  const accepted = (kind: Decision["kind"], allowed: string[]) => decisions.filter((d) => d.kind === kind && d.by.id !== revision?.by.id && (!allowed.length || allowed.includes(d.by.id)) && d.pass).length;
  if (accepted("review", rules.reviewers) < rules.reviews) out.push("Needs " + rules.reviews + " review approval(s)");
  if (accepted("qa", rules.testers) < rules.qa) out.push("Needs " + rules.qa + " QA pass(es)");
  if (rules.owner && !decisions.some((d) => d.kind === "review" && d.by.id === YOU && d.pass)) out.push("Needs your approval");
  if (decisions.some((d) => !d.pass)) out.push("Changes requested or QA failed");
  return out;
}

const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const id = (x: unknown, size = 64): x is string => typeof x === "string" && x.length <= size && /^[A-Za-z0-9_-]+$/.test(x);
const hex = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{16}$/.test(x);
const text = (x: unknown, max: number = FLOW.text): x is string => typeof x === "string" && !!x.trim() && x.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(x);
const int = (x: unknown, max: number): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max;
export function flowRules(v: unknown): Rules | null {
  if (!obj(v)) return null;
  const { reviews, qa, owner, reviewers, testers } = v;
  const ids = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 30 && x.every(hex);
  return int(reviews, 30) && int(qa, 30) && typeof owner === "boolean" && ids(reviewers) && ids(testers)
    ? { reviews, qa, owner, reviewers: [...new Set(reviewers)], testers: [...new Set(testers)] } : null;
}

export type FlowInput =
  | { action: "skill" }
  | { action: "detail"; card: string; revision?: number; offset?: number }
  | { action: "status" | "stop" | "release"; card: string }
  /** Without a card its title makes one. `ws`: an id, or a name when `dev` is left out; neither is needed when one workspace is linked. */
  | { action: "start"; card?: string; title?: string; dev?: string; ws?: string; text: string; qa?: number }
  /** An agent reads all of a card at once: its state, its worker, and the changes of the latest revision from `offset` on. */
  | { action: "look"; card: string; offset: number }
  | { action: "publish" | "tell"; card: string; text: string }
  | { action: "diff"; card: string; revision: number; offset: number }
  | { action: "share"; card: string; revision: number; dev: string; ws: string; transfer?: "branch" }
  | { action: "comment"; card: string; revision: number; text: string; file?: string; line?: number; side?: "before" | "after"; parent?: string }
  | { action: "resolve"; card: string; revision: number; comment: string; resolved: boolean }
  | { action: "review" | "qa"; card: string; /** Left out: the latest. */ revision?: number; pass: boolean; text: string };

export function flowInput(v: unknown): FlowInput | null {
  if (!obj(v)) return null;
  const { action, card, revision, dev, ws, file, line, side, parent, comment, resolved, pass, offset, qa } = v, message = v.text;
  if (action === "skill") return { action };
  if (action === "start") {
    if (card !== undefined && (typeof card !== "string" || !/^[1-9]\d{0,8}$/.test(card)) || card === undefined && !text(v.title, 140)) return null;
    if (dev !== undefined && (!id(dev) || !id(ws, 32)) || ws !== undefined && !text(ws, 100) || !text(message) || (qa !== undefined && (!int(qa, FLOW.revisions) || qa === 0 || card === undefined))) return null;
    return { action, ...(card === undefined ? { title: (v.title as string).trim() } : { card: card as string }), ...(dev === undefined ? {} : { dev: dev as string }), ...(ws === undefined ? {} : { ws: ws as string }), text: message, ...(qa ? { qa: qa as number } : {}) };
  }
  if (typeof card !== "string" || !/^[1-9]\d{0,8}$/.test(card)) return null;
  if (action === "detail") {
    if (revision !== undefined && (!int(revision, FLOW.revisions) || !revision) || offset !== undefined && !int(offset, FLOW.comments)) return null;
    return { action, card, ...(typeof revision === "number" ? { revision } : {}), ...(typeof offset === "number" ? { offset } : {}) };
  }
  if (action === "status" || action === "stop" || action === "release") return { action, card };
  if (action === "publish" || action === "tell") return text(message) ? { action, card, text: message } : null;
  if (action === "look") return int(offset ?? 0, FLOW.patch) ? { action, card, offset: (offset ?? 0) as number } : null;
  if ((action === "review" || action === "qa") && revision === undefined) return typeof pass === "boolean" && text(message) ? { action, card, pass, text: message } : null;
  if (!int(revision, FLOW.revisions) || !revision) return null;
  if (action === "diff") return int(offset, FLOW.patch) ? { action, card, revision, offset } : null;
  if (action === "share") return id(dev) && id(ws, 32) && (v.transfer === undefined || v.transfer === "branch")
    ? { action, card, revision, dev, ws, ...(v.transfer ? { transfer: v.transfer } : {}) } : null;
  if (action === "review" || action === "qa") return typeof pass === "boolean" && text(message) ? { action, card, revision, pass, text: message } : null;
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
  | { do: "start"; run: string; ws: string; coding: Coding; text: string; verify?: string; previous?: string; /** Whose worker it is, and for which card. */ by?: Actor; card?: { id: string; title: string } }
  | { do: "status" | "stop"; run: string }
  | { do: "tell"; run: string; by: string; text: string }
  | { do: "patch"; run: string; offset: number }
  | { do: "apply"; run: string; ws: string; source: string; branch?: boolean }
  | { do: "offer"; run: string; keys: string[] }
  | { do: "drop"; run: string; branch: string };

function workerOf(by: unknown, card: unknown): { by: Actor; card: { id: string; title: string } } | null {
  if (!obj(by) || !obj(card) || !hex(by.id) || !text(by.name, 80) || !text(card.title, 140)) return null;
  if (typeof card.id !== "string" || !/^[1-9]\d{0,8}$/.test(card.id)) return null;
  return { by: { id: by.id, name: by.name }, card: { id: card.id, title: card.title } };
}

export function workspaceJob(v: unknown): WorkspaceJob | null {
  if (!obj(v) || !hex(v.run)) return null;
  const { run, ws, offset, source } = v;
  if (v.do === "status" || v.do === "stop") return { do: v.do, run };
  if (v.do === "tell") return text(v.text) && text(v.by, 80) ? { do: v.do, run, by: v.by, text: v.text } : null;
  if (v.do === "patch" && int(offset, FLOW.patch)) return { do: v.do, run, offset };
  if (v.do === "apply" && id(ws, 32) && id(source)) return { do: v.do, run, ws, source, ...(v.branch === true ? { branch: true } : {}) };
  if (v.do === "offer" && Array.isArray(v.keys) && v.keys.length <= 50 && v.keys.every((k) => typeof k === "string" && /^[a-f0-9]{32}$/.test(k))) return { do: v.do, run, keys: v.keys };
  if (v.do === "drop" && typeof v.branch === "string" && /^doroko\/handover-[a-f0-9]{16}$/.test(v.branch)) return { do: v.do, run, branch: v.branch };
  if (v.do === "start" && id(ws, 32) && text(v.text, 4000)) {
    const coding = flowCoding(v.coding), worker = v.by === undefined && v.card === undefined ? {} : workerOf(v.by, v.card);
    if (coding && worker && (v.verify === undefined || hex(v.verify)) && (v.previous === undefined || hex(v.previous))) return { do: v.do, run, ws, coding, text: v.text, ...worker, ...(typeof v.verify === "string" ? { verify: v.verify } : {}), ...(typeof v.previous === "string" ? { previous: v.previous } : {}) };
  }
  return null;
}
