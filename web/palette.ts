/** One thing the quick switcher can jump to. */
export type TargetIcon = "message" | "monitor" | "calendar" | "user" | "folder" | "file" | "branch" | "terminal" | "agent" | "mentor" | "smile" | "gauge";
/** `hash` is where it goes (an address like "#/d/abc/w/xyz/git"). */
export type Target = { id: string; label: string; hint?: string; icon: TargetIcon; hash: string };

const KEY = "doroko:recent-targets", MAX_RECENT = 6;
const ICONS = new Set<string>(["message", "calendar", "monitor", "user", "folder", "file", "branch", "terminal", "agent"]);
/** The places opened from the switcher, newest first (kept in this browser only). */
export function readRecent(storage: Pick<Storage, "getItem"> | undefined = typeof localStorage === "undefined" ? undefined : localStorage): Target[] {
  try {
    const list = JSON.parse(storage?.getItem(KEY) ?? "[]");
    if (!Array.isArray(list)) return [];
    return list.filter((t) => t && typeof t.id === "string" && typeof t.label === "string" && typeof t.hash === "string" && t.hash.startsWith("#/") && ICONS.has(t.icon)
      && (t.hint === undefined || typeof t.hint === "string")).slice(0, MAX_RECENT).map((t) => ({ id: t.id, label: t.label, hint: t.hint, icon: t.icon, hash: t.hash }));
  } catch { return []; }
}
export function pushRecent(t: Target, storage: Pick<Storage, "getItem" | "setItem"> | undefined = typeof localStorage === "undefined" ? undefined : localStorage) {
  try { storage?.setItem(KEY, JSON.stringify([t, ...readRecent(storage).filter((x) => x.id !== t.id)].slice(0, MAX_RECENT))); } catch { /* private mode or full: the list is a convenience */ }
}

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
