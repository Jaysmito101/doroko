import { CARD_STATES, PRIORITIES, type Card, type CardState, type Priority } from "../shared/channel.ts";

// What a channel's board shows, without any UI, so it can be unit-tested.

export type BoardSort = "priority" | "newest" | "oldest" | "updated";
/** `who`: an agent's id, YOU, NOBODY, or "" for anyone. `priority`: NO_PRIORITY for cards without one, "" for any. */
export type BoardFilter = { query: string; who: string; priority: Priority | typeof NO_PRIORITY | ""; sort: BoardSort };
export const NOBODY = "nobody", NO_PRIORITY = "none";
export const NO_FILTER: BoardFilter = { query: "", who: "", priority: "", sort: "priority" };
export const STATES = Object.keys(CARD_STATES) as CardState[];
const ORDER = Object.keys(PRIORITIES);

export const isFiltered = (f: BoardFilter) => !!(f.query.trim() || f.who || f.priority);
const textOf = (c: Card) => [`#${c.id}`, c.title, c.note, c.who?.name, c.priority && PRIORITIES[c.priority], CARD_STATES[c.state], ...(c.files ?? []).map((f) => f.name)].filter(Boolean).join("\n").toLocaleLowerCase();
const rank = (c: Card) => c.priority ? ORDER.indexOf(c.priority) : ORDER.length;
const closed = (s: CardState) => s === "done" || s === "cancelled";

/** The cards of each column that fit the filter, sorted. Every word must be found; "#12" is that card alone, not #120. */
export function boardColumns(cards: Card[], f: BoardFilter): Record<CardState, Card[]> {
  const words = f.query.toLocaleLowerCase().split(/\s+/).filter(Boolean), out = Object.fromEntries(STATES.map((s) => [s, [] as Card[]])) as Record<CardState, Card[]>;
  for (const c of cards) {
    if (f.who && (f.who === NOBODY ? !!c.who : c.who?.id !== f.who)) continue;
    if (f.priority && (f.priority === NO_PRIORITY ? !!c.priority : c.priority !== f.priority)) continue;
    const text = words.length ? textOf(c) : "";
    if (words.every((w) => /^#\d+$/.test(w) ? w === `#${c.id}` : text.includes(w))) out[c.state].push(c);
  }
  for (const s of STATES) out[s].sort((a, b) => f.sort === "newest" ? Number(b.id) - Number(a.id) : f.sort === "oldest" ? Number(a.id) - Number(b.id)
    : f.sort === "updated" || closed(s) ? b.at - a.at : rank(a) - rank(b));
  return out;
}

/** How much of the width a column gets next to the others: a crowded one up to three times as much. */
export const columnShare = (cards: number) => Math.min(3, Math.max(1, Math.ceil(cards / 8)));
