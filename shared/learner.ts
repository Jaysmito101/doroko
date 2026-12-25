import type { JournalEntry, JournalPage, LearnerRecord, MentorCheck, MentorHunt, MentorNote, MentorState, MentorTopic, MentorTrait } from "./agentchat.ts";

/**
 * One picture of the learner out of many conversations' Mentor Mode records, and whether they are getting better. Used by the daemon (what
 * a mentor is told) and the dashboard (the Learning page), so both say the same thing.
 */
export const learnerKey = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const mean = (l: number[]) => l.reduce((n, x) => n + x, 0) / l.length;

export type Point = { at: number; value: number };
export type Trend = { dir: "up" | "down" | "flat" | "unknown"; now: number; before: number; n: number };
/** Fewer results than this say nothing about a direction. */
export const TREND_MIN = 6;
const TREND_STEP = 0.35;
/** The latest results (up to ten) against as many before them. `now` is the average of the latest ones, also when it is too early for a direction. */
export function trendOf(points: Point[]): Trend {
  const l = [...points].sort((a, b) => a.at - b.at).map((p) => p.value), n = l.length;
  if (!n) return { dir: "unknown", now: 0, before: 0, n };
  if (n < TREND_MIN) return { dir: "unknown", now: mean(l), before: 0, n };
  const half = Math.min(10, Math.floor(n / 2)), now = mean(l.slice(-half)), before = mean(l.slice(-2 * half, -half)), d = now - before;
  return { dir: d >= TREND_STEP ? "up" : d <= -TREND_STEP ? "down" : "flat", now, before, n };
}

const uniqBy = <T,>(list: T[], id: (x: T) => string, better: (a: T, b: T) => boolean) => {
  const m = new Map<string, T>();
  for (const x of list) { const old = m.get(id(x)); if (!old || better(x, old)) m.set(id(x), x); }
  return [...m.values()];
};
/** Forks and handovers copy a record: the same check or bug, at the same moment, counts once. */
export const allChecks = (states: MentorState[]): MentorCheck[] =>
  uniqBy(states.flatMap((s) => s.checks ?? []), (c) => learnerKey(c.topic) + "\0" + c.at, () => false).sort((a, b) => b.at - a.at);
export const allHunts = (states: MentorState[]): MentorHunt[] =>
  uniqBy(states.flatMap((s) => s.hunts ?? []), (h) => learnerKey(h.topic) + "\0" + h.first, (a, b) => a.at > b.at).sort((a, b) => b.at - a.at);
const solved = (h: MentorHunt) => h.outcome === "found" || h.outcome === "told";

/** Seen in several conversations: one trait, counted together. */
export function allTraits(states: MentorState[]): MentorTrait[] {
  const traits = new Map<string, MentorTrait>();
  for (const t of uniqBy(states.flatMap((s) => s.traits ?? []), (t) => learnerKey(t.name) + "\0" + t.first, (a, b) => a.seen > b.seen)) {
    const old = traits.get(learnerKey(t.name));
    traits.set(learnerKey(t.name), old ? { ...(t.at > old.at ? t : old), seen: old.seen + t.seen, first: Math.min(old.first, t.first) } : t);
  }
  return [...traits.values()].sort((a, b) => b.seen - a.seen || b.at - a.at);
}

export type Progress = {
  /** Every graded answer and finished bug, oldest first. */
  results: (Point & { label: string; bug: boolean })[];
  skill: Trend; bugs: Trend;
  /** Finished bugs, how many the learner found themselves, and the hints they needed (0 to 4: lower is better). */
  solved: number; found: number; hints: Trend;
};
export function progressOf(states: MentorState[]): Progress {
  const checks = allChecks(states), hunts = allHunts(states).filter(solved);
  const graded = checks.map((c) => ({ at: c.at, value: c.rating, label: c.topic, bug: false }));
  const bugs = hunts.flatMap((h) => (h.rating ? [{ at: h.at, value: h.rating, label: h.topic, bug: true }] : []));
  const results = [...graded, ...bugs].filter((p) => p.at > 0).sort((a, b) => a.at - b.at);
  return { results, skill: trendOf(results), bugs: trendOf(bugs), solved: hunts.length, found: hunts.filter((h) => h.outcome === "found").length,
    hints: trendOf(hunts.map((h) => ({ at: h.at, value: h.hints }))) };
}

/** One entry per project (workspace), the most recently used first. */
export function byProject(records: LearnerRecord[]) {
  const ws = new Map<string, LearnerRecord[]>();
  for (const r of records) ws.set(r.ws, [...(ws.get(r.ws) ?? []), r]);
  return [...ws].map(([id, list]) => ({ ws: id, records: list, at: Math.max(...list.map((r) => r.updatedAt)), progress: progressOf(list.map((r) => r.learning)) }))
    .sort((a, b) => b.at - a.at);
}

const WORD = { up: "improving", down: "slipping", flat: "steady", unknown: "" };
/** A line for the mentor, or nothing while there is too little to go on. */
export function progressText(states: MentorState[]): string {
  const p = progressOf(states), f = (n: number) => n.toFixed(1), out: string[] = [];
  if (p.skill.dir !== "unknown") out.push(`overall ${WORD[p.skill.dir]} (${f(p.skill.before)} to ${f(p.skill.now)} of 5)`);
  if (p.solved) out.push(`found ${p.found} of ${p.solved} bugs themselves${p.hints.dir === "unknown" ? "" : `, hints per bug ${f(p.hints.before)} to ${f(p.hints.now)}`}`);
  return out.join("; ");
}

/** The latest word on each topic. */
export const allTopics = (states: MentorState[]): MentorTopic[] =>
  uniqBy(states.flatMap((s) => s.topics ?? []), (t) => learnerKey(t.topic), (a, b) => a.at > b.at).sort((a, b) => b.at - a.at);

export type JournalQuery = { from?: number; limit?: number; thread?: string; ws?: string[]; kind?: MentorNote["kind"]; find?: string };
/** Notes from many conversations as one list, newest first, a page at a time. A note a fork copied is listed once. */
export function journalPage(records: { id: string; ws: string; learning: MentorState }[], { from = 0, limit = 25, thread, ws, kind, find }: JournalQuery): JournalPage {
  const seen = new Set<string>(), q = learnerKey(find ?? "");
  const all = records.filter((r) => (!thread || r.id === thread) && (!ws || ws.includes(r.ws)))
    .flatMap((r) => (r.learning.notes ?? []).map((n): JournalEntry => ({ ...n, id: r.id, ws: r.ws })))
    .filter((n) => { const k = `${n.at}\0${n.topic}\0${n.text}`; return (!kind || n.kind === kind) && (!q || learnerKey(`${n.topic} ${n.work} ${n.text}`).includes(q)) && !seen.has(k) && !!seen.add(k); })
    .sort((a, b) => b.at - a.at);
  return { entries: all.slice(from, from + limit), total: all.length };
}
