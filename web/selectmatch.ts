// Pure option matching for the Select dropdown (no UI imports, so it can be unit-tested).

export type Matchable = { value: string; label: string; hint?: string };

const BOUNDARY = "/._- :@#";

/**
 * Filters options by every word of the query (any order, case-insensitive, across label, value and hint), then ranks them:
 * exact, label prefix, a word inside the label ("pr" finds "feature/pr-search" before "improve"), anywhere in the label, other fields.
 * Ties keep the original order, so a list sorted by recency stays that way.
 */
export function matchOptions<T extends Matchable>(options: T[], query: string): T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return options;
  const first = words[0]!;
  const hits: { o: T; score: number; i: number }[] = [];
  options.forEach((o, i) => {
    const label = o.label.toLowerCase(), value = o.value.toLowerCase();
    const hay = `${label}\n${value}\n${(o.hint ?? "").toLowerCase()}`;
    if (!words.every((w) => hay.includes(w))) return;
    const at = label.indexOf(first);
    const score = label === first || value === first ? 0
      : at === 0 ? 1
      : at > 0 && BOUNDARY.includes(label[at - 1]!) ? 2
      : at > 0 ? 3 : 4;
    hits.push({ o, score, i });
  });
  return hits.sort((a, b) => a.score - b.score || a.i - b.i).map((h) => h.o);
}

/** Non-overlapping [start, end) ranges of the first occurrence of each query word in `text`, for highlighting. */
export function matchRanges(text: string, query: string): [number, number][] {
  const lower = text.toLowerCase();
  const ranges: [number, number][] = [];
  for (const w of query.trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = lower.indexOf(w);
    if (at >= 0) ranges.push([at, at + w.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([r[0], r[1]]);
  }
  return merged;
}
