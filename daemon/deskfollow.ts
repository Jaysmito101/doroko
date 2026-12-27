import type { Block } from "../shared/agentchat.ts";
import { ASK_LIMITS, parseFormFields } from "../shared/asks.ts";
import { BRIDGE_LIMITS } from "../shared/bridge.ts";
import type { DeskProgress } from "../shared/desk.ts";
import { PAGE_KEY, PAGES } from "../shared/peerops.ts";
import { WIDGET_LIMITS, clampHeight } from "../shared/widget.ts";
import { ApiError } from "./bridge/types.ts";

export const REPLY_RETENTION = 3 * 3600_000;
type Report = { id: string; state: string; report: string };

function temporary(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false;
  if (e.status === 502 || e.status === 503) return !/too old/i.test(e.message);
  // PeerError also covers refusals and authentication failures. Only retry transport loss.
  return e.status === 400 && /channel (?:to the other device )?(?:is )?(?:closed|dropped)|could not be reached/i.test(e.message);
}

type Ask = Extract<Block, { k: "ask" }>;
/** What is long in a block and seldom changes: a widget's page, the text of a plan. */
const longOf = (b: Block) => b.k === "widget" && b.html ? { id: b.id, html: b.html, data: b.data } : b.k === "ask" && b.markdown ? { id: b.id, html: b.markdown, data: undefined } : undefined;
const keyOf = (b: { id: string; html: string; data?: string }) => `${b.id}:${Bun.hash(JSON.stringify([b.html, b.data ?? ""])).toString(36)}`;
/** A reply as it goes to another device: widgets and plans without their pages, and one page it does not have yet. `left`: more have to follow. */
export function pagesOut(blocks: Block[], have: string[]): { blocks: Block[]; page?: DeskProgress["page"]; left: boolean } {
  const missing = blocks.flatMap((x) => { const l = longOf(x); return l && !have.includes(keyOf(l)) ? [l] : []; }), b = missing[0];
  return { blocks: blocks.map((x) => x.k === "widget" ? { k: "widget", id: x.id, title: x.title, html: "", ...(x.height ? { height: x.height } : {}) } : x.k === "ask" && x.markdown ? { ...x, markdown: "" } : x), ...(b ? { page: { key: keyOf(b), html: b.html, ...(b.data !== undefined ? { data: b.data } : {}) } } : {}), left: missing.length > 1 };
}
/** The pages one reply got from another device. What comes from there is checked like anything else. `taken`: another reply has a block with that id. */
export function pagesFrom(taken: (id: string) => boolean) {
  const pages = new Map<string, { key: string; html: string; data?: string }>();
  const json = (s: string) => { try { JSON.parse(s); return true; } catch { return false; } };
  return {
    have: () => [...pages.values()].map((x) => x.key).slice(-PAGES),
    take: (p: DeskProgress["page"]) => {
      if (!p || typeof p.key !== "string" || !PAGE_KEY.test(p.key)) return;
      const ok = typeof p.html === "string" && p.html.length <= WIDGET_LIMITS.html && (p.data === undefined || typeof p.data === "string" && p.data.length <= WIDGET_LIMITS.data && json(p.data));
      pages.set(p.key.slice(0, 16), { key: p.key, html: ok ? p.html : "", ...(ok && p.data !== undefined ? { data: p.data } : {}) }); // a bad one counts as here, so it is not sent again
    },
    /** A widget, question or progress bar as it may be shown here: nothing until its page is here. */
    block: (b: Block): Block[] => {
      if (b.k === "progress") return typeof b.label === "string" ? [{ k: "progress", label: b.label.slice(0, 200), done: b.done === true, ...(Number.isFinite(b.value) ? { value: b.value } : {}), ...(Number.isFinite(b.max) ? { max: b.max } : {}) }] : [];
      if (b.k === "ask") return taken(b.id) ? [] : askFrom(b, pages.get(b.id)?.html);
      if (b.k !== "widget") return [];
      const p = pages.get(b.id);
      return p?.html && !taken(b.id) ? [{ k: "widget", id: b.id, title: String(b.title ?? "").slice(0, WIDGET_LIMITS.title), html: p.html, ...(p.data !== undefined ? { data: p.data } : {}), ...(b.height ? { height: clampHeight(b.height) } : {}) }] : [];
    },
  };
}

/** A question from another device: only the kinds an agent has there, a plain one, a form or a plan. Never an approval, a review or a secret. */
function askFrom(b: Ask, page: string | undefined): Block[] {
  const text = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max;
  if (typeof b.id !== "string" || !/^[0-9a-f]{16}$/.test(b.id) || !text(b.question, BRIDGE_LIMITS.question) || !["waiting", "open", "answered", "expired", "cancelled"].includes(b.state)) return [];
  if (!Array.isArray(b.options) || b.options.length > BRIDGE_LIMITS.options || !b.options.every((x) => text(x, BRIDGE_LIMITS.option))) return [];
  const base: Ask = { k: "ask", id: b.id, question: b.question, options: b.options, allowText: b.allowText === true, state: b.state, at: Number.isFinite(b.at) ? b.at : 0, ...(typeof b.answer === "string" && b.answer.length <= ASK_LIMITS.answer ? { answer: b.answer } : {}) };
  if (b.kind === undefined) return b.later === true ? [{ ...base, later: true }] : [];
  if (!text(b.title, ASK_LIMITS.title)) return [];
  if (b.kind === "form") try { return [{ ...base, kind: "form", title: b.title, fields: parseFormFields(b.fields) }]; } catch { return []; }
  return b.kind === "plan" && text(page, ASK_LIMITS.plan) ? [{ ...base, kind: "plan", title: b.title, markdown: page }] : [];
}

/** Follow an accepted job. Reopen the channel on each poll, never resubmit the original call.
 * A missing acknowledgement is safe: only send the report if the peer still wants that exact request. */
export async function* followJob(io: {
  poll: (stop: boolean) => Promise<DeskProgress>;
  send: (result: Report) => Promise<void>;
  reports: Map<string, Report>;
  reconnecting: () => void;
  stopped: () => boolean;
  sleep: (ms: number) => Promise<void>;
}): AsyncGenerator<DeskProgress> {
  let delay = 1200;
  for (;;) {
    for (let left = delay; left > 0 && !io.stopped(); left -= 600) await io.sleep(Math.min(left, 600));
    const stop = io.stopped();
    try {
      const progress = await io.poll(stop);
      if (stop || io.stopped()) {
        if (!stop) continue;
        return;
      }
      const pending = progress.want && io.reports.get(progress.want.id);
      if (pending && progress.state === "running") {
        await io.send(pending);
        io.reports.delete(pending.id);
      }
      delay = 1200;
      yield progress;
      if (progress.state !== "running") return;
    } catch (e) {
      if (stop) return;
      if (io.stopped()) continue;
      if (!temporary(e)) throw e;
      io.reconnecting();
      delay = Math.min(15_000, delay * 2);
    }
  }
}
