import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Thread, Turn } from "../shared/agentchat.ts";
import { addUsed, DAY, dayOf, none, RANGES, type Range, type UsageHistory, type Used, type UsedChat, type UsedDay } from "../shared/usagelog.ts";
import { writeAtomic } from "./atomicfile.ts";
import { threads } from "./chatstate.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import * as personas from "./persona.ts";
import { behind } from "./personaengine.ts";

/**
 * What every reply used, one line each, kept apart from the conversations: deleting a chat does not change what it cost. Only numbers and ids, never what
 * was said. Replies from before this file existed are taken from the conversations that are still here.
 *
 * The cost is what the coding agent reported, or else an estimate from the list prices of the API. On a subscription it is what the same use would have cost.
 */
type Line = { /** The reply. */ i: string; at: number; who: string; a: string; m?: string; in: number; out: number; hit?: number; /** Dollars; left out when the price is not known. */ $?: number; /** The chat, for the person's own. */ t?: string; ws?: string };
const KEEP = 400 * DAY, file = () => join(configDir(), "usage-log.jsonl");
let torn = false, from = "", lines: Line[] = [], sums = new Map<string, { in: number; out: number; hit: number; cost: number }>();
const good = (l: Line) => l && typeof l.i === "string" && typeof l.who === "string" && typeof l.a === "string" && [l.at, l.in, l.out].every(Number.isFinite);
function count(l: Line) {
  lines.push(l);
  const s = sums.get(l.i) ?? { in: 0, out: 0, hit: 0, cost: 0 };
  s.in += l.in; s.out += l.out; s.hit += l.hit ?? 0; s.cost += l.$ ?? 0; sums.set(l.i, s);
}
function load() {
  if (from === file()) return;
  from = file(); torn = false; lines = []; sums = new Map();
  let text = ""; try { text = readFileSync(from, "utf8"); } catch { return; }
  torn = !!text && !text.endsWith("\n"); // the next line must not go on it
  let old = 0;
  for (const row of text.split("\n")) if (row) try { const l = JSON.parse(row) as Line; if (!good(l)) continue; if (Date.now() - l.at > KEEP) old++; else count(l); } catch { /* cut off by a crash */ }
  if (old > 1000) writeAtomic(from, lines.map((l) => JSON.stringify(l) + "\n").join(""));
}

/** Dollars for a million tokens, as listed on 30 December 2026; the list OpenCode keeps on this device is newer and goes first. */
type Price = { input: number; output: number; cache_read?: number };
const LISTED: Record<string, Price> = {
  "gpt-6-luna": { input: .1, output: .5, cache_read: .01 }, "gpt-6.1-terra": { input: 1, output: 5, cache_read: .05 }, "gpt-6-sol": { input: 2, output: 10, cache_read: .2 }, "gpt-6.1-sol": { input: 2, output: 10, cache_read: .1 }, "gpt-6.2-sol": { input: 2, output: 10, cache_read: .1 },
  "gpt-6-astra": { input: 10, output: 50, cache_read: 1 }, "gpt-6.2-astra": { input: 8, output: 40, cache_read: .4 }, "gpt-6.3-astra": { input: 8, output: 40, cache_read: .4 },
};
let prices: { at: number; list: Record<string, Price> } | undefined;
function priceOf(agent: string, model = ""): Price | undefined {
  if (agent !== "codex" && agent !== "claude-code") return; // others name a provider, whose price may differ
  if (!prices || Date.now() - prices.at > DAY) {
    const list = { ...LISTED };
    try {
      const all = JSON.parse(readFileSync(join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "opencode", "models.json"), "utf8"));
      for (const by of ["openai", "anthropic"]) for (const [id, m] of Object.entries<{ cost?: Price }>(all?.[by]?.models ?? {})) if ([m.cost?.input, m.cost?.output].every((x) => Number.isFinite(x) && x! >= 0)) list[id] = m.cost!;
    } catch { /* not installed here */ }
    prices = { at: Date.now(), list };
  }
  return Object.hasOwn(prices.list, model) ? prices.list[model] : undefined;
}
export const estimate = (agent: string, model: string | undefined, u: { input: number; output: number; cached?: number }) => {
  const p = priceOf(agent, model);
  return p && (u.input * p.input + u.output * p.output + (u.cached ?? 0) * (p.cache_read ?? p.input)) / 1e6;
};

type Reply = { id: string; at: number; who: string; agent: string; model?: string; thread?: string; ws?: string; usage: { input: number; output: number; cached?: number; cost?: number } };
/** Counts a reply. One that goes on later is counted again with only what is new. */
function put(r: Reply): Line | undefined {
  load();
  const had = sums.get(r.id) ?? { in: 0, out: 0, hit: 0, cost: 0 }, u = r.usage, more = { input: Math.max(0, u.input - had.in), output: Math.max(0, u.output - had.out), cached: Math.max(0, (u.cached ?? 0) - had.hit) };
  if (!more.input && !more.output && !more.cached) return;
  const cost = u.cost !== undefined ? Math.max(0, u.cost - had.cost) : estimate(r.agent, r.model, more);
  const l: Line = { i: r.id, at: r.at, who: r.who, a: r.agent, ...(r.model ? { m: r.model } : {}), in: more.input, out: more.output, ...(more.cached ? { hit: more.cached } : {}), ...(cost === undefined ? {} : { $: Math.round(cost * 1e6) / 1e6 }), ...(r.thread ? { t: r.thread, ws: r.ws } : {}) };
  count(l);
  return l;
}
function write(l: Line[]) {
  if (!l.length) return;
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  appendFileSync(file(), (torn ? "\n" : "") + l.map((x) => JSON.stringify(x) + "\n").join(""), { mode: 0o600 }); torn = false;
}
/** A reply another agent gave in this chat is on its own page too, and counted there; one that came with a handover was counted where it was given. */
const replyOf = (t: Thread, turn: Turn): Reply | undefined => !turn.usage || turn.guest || turn.imported || turn.state === "running" ? undefined : {
  id: turn.id, at: turn.endedAt || turn.startedAt, agent: t.agent, model: turn.model ?? t.model, usage: turn.usage,
  ...(t.desk || t.helper ? { who: (t.desk ?? t.helper)!.persona } : { who: "chats", thread: t.id, ws: t.ws }),
};
export function used(t: Thread, turn: Turn) {
  try { const r = replyOf(t, turn), l = r && put(r); if (l) write([l]); } catch { /* the reply matters more than its count */ }
}
/** A small question Doroko asked by itself. */
behind.count = (agent, model, usage, who = "background") => {
  try { const l = put({ id: crypto.randomUUID(), at: Date.now(), who, agent, model, usage }); if (l) write([l]); } catch { /* as above */ }
};
/** What was used before there was a file, and what a crash kept from it. */
export function catchUp(logger: Logger) {
  const l = [...threads.values()].flatMap((t) => t.turnList.flatMap((x) => { const r = replyOf(t, x), one = r && Date.now() - r.at < KEEP && put(r); return one ? [one] : []; }));
  try { write(l); if (l.length) logger.info(`usage: ${l.length} earlier replies counted`); } catch (e) { logger.warn(`usage: ${(e as Error).message}`); }
}

const usedIn = (l: Line): Used => ({ input: l.in, output: l.out, cached: l.hit ?? 0, cost: l.$ ?? 0, unpriced: l.$ === undefined ? l.in + l.out : 0, replies: 1 });
export function history(tz: number, now = Date.now()): UsageHistory {
  load();
  const today = dayOf(now, tz), days = new Map<string, UsedDay>(), per = Object.fromEntries(RANGES.map((n) => [n, new Map<string, UsedChat>()])) as Record<Range, Map<string, UsedChat>>, names: Record<string, string> = {};
  for (const l of lines) {
    const day = dayOf(l.at, tz), ago = today - day; if (ago >= RANGES.at(-1)!) continue;
    const model = l.m ?? "", key = [day, l.who, l.a, model].join("\n"), u = usedIn(l);
    const d = days.get(key) ?? { ...none(), day, who: l.who, agent: l.a, model }; days.set(key, addUsed(d, u));
    if (l.who !== "chats" && l.who !== "background" && l.who !== "editor") names[l.who] ??= personas.get(l.who)?.name ?? "Deleted agent";
    if (l.t) for (const n of RANGES) if (ago < n) {
      const t = threads.get(l.t), c = per[n].get(l.t) ?? { ...none(), thread: l.t, ws: l.ws ?? "", title: t?.title.slice(0, 100) ?? "Deleted chat", open: !!t };
      per[n].set(l.t, addUsed(c, u));
    }
  }
  const chats = Object.fromEntries(RANGES.map((n) => [n, [...per[n].values()].sort((a, b) => b.cost - a.cost || b.input + b.output - a.input - a.output).slice(0, 10)])) as UsageHistory["chats"];
  return { ...(lines.length ? { since: lines.reduce((m, l) => Math.min(m, l.at), Infinity) } : {}), days: [...days.values()].sort((a, b) => a.day - b.day), names, chats };
}
