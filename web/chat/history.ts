/**
 * Recalling earlier messages with the up and down arrows, like a terminal. `list` is oldest first. `at` is how far back we are
 * (-1 = not recalling: the box holds what the person is typing, which is remembered in `draft` so down-arrow can bring it back).
 */
export type Recall = { at: number; draft: string };
export const MAX_HISTORY = 30;
export const fresh = (): Recall => ({ at: -1, draft: "" });

/** Add a sent message (not a repeat of the last one, not empty). */
export function remember(list: string[], text: string): string[] {
  const t = text.trim();
  if (!t || list[list.length - 1] === t) return list;
  return [...list, t].slice(-MAX_HISTORY);
}

/** Up arrow: step back. Only starts when the box is empty (so it never steals the arrow from someone editing text). */
export function back(list: string[], r: Recall, current: string): { text: string; r: Recall } | null {
  if (!list.length) return null;
  if (r.at === -1) { if (current !== "") return null; return { text: list[list.length - 1]!, r: { at: list.length - 1, draft: current } }; }
  if (r.at === 0) return { text: list[0]!, r };
  return { text: list[r.at - 1]!, r: { at: r.at - 1, draft: r.draft } };
}

/** Down arrow: step forward; past the newest message the box returns to what was being typed. */
export function forward(list: string[], r: Recall): { text: string; r: Recall } | null {
  if (r.at === -1) return null;
  if (r.at >= list.length - 1) return { text: r.draft, r: fresh() };
  return { text: list[r.at + 1]!, r: { at: r.at + 1, draft: r.draft } };
}
