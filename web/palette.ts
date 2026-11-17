/** One thing the quick switcher can jump to. */
export type Target = { id: string; label: string; hint?: string; icon: "monitor" | "user" | "folder" | "file" | "branch" | "terminal" | "agent"; go: () => void };

/**
 * Keeps the targets that match every word of the query (case-insensitive, in the label or the hint) and ranks them:
 * a label that starts with the query first, then a label that contains it, then the rest in their original order.
 */
export function rankTargets<T extends { label: string; hint?: string }>(items: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  const q = words.join(" ");
  const scored: { item: T; score: number; i: number }[] = [];
  items.forEach((item, i) => {
    const label = item.label.toLowerCase(), hay = label + " " + (item.hint ?? "").toLowerCase();
    if (!words.every((w) => hay.includes(w))) return;
    scored.push({ item, i, score: label.startsWith(q) ? 0 : label.includes(q) ? 1 : words.every((w) => label.includes(w)) ? 2 : 3 });
  });
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).map((s) => s.item);
}
