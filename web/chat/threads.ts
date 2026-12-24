import type { ThreadSummary } from "../../shared/agentchat.ts";
import { addDays, startOfDay } from "../calendar/model.ts";

/** A conversation counts as working, or as needing you, when it or any of its side threads does. */
export const busy = (t: ThreadSummary) => !!t.running || !!t.limitWait || !!t.threads?.some((k) => k.running);
export const asking = (t: ThreadSummary) => !!t.waiting || !!t.threads?.some((k) => k.waiting);

/** The section of the conversations that were put away. */
export const RESOLVED = "Resolved";

/** The conversation list, in sections: what is running (waiting for you first), then by age, then the resolved ones. `q` keeps the ones containing every typed word. */
export function groupThreads<T extends ThreadSummary>(threads: T[], q = "", now = Date.now()): [string, T[]][] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const today = startOfDay(now), yesterday = addDays(today, -1), week = addDays(today, -7);
  const groups: [string, T[]][] = [["Active", []], ["Today", []], ["Yesterday", []], ["Last 7 days", []], ["Older", []], [RESOLVED, []]];
  for (const t of [...threads].sort((a, b) => Number(asking(b)) - Number(asking(a)) || b.updatedAt - a.updatedAt)) {
    const text = `${t.title} ${t.preview ?? ""}`.toLowerCase();
    if (!words.every((w) => text.includes(w))) continue;
    groups[busy(t) ? 0 : t.resolved ? 5 : t.updatedAt >= today ? 1 : t.updatedAt >= yesterday ? 2 : t.updatedAt >= week ? 3 : 4]![1].push(t);
  }
  return groups.filter(([, l]) => l.length);
}

const OPEN_SIDE = "doroko:openSide", OPEN_SIDE_KEEP = 100;
/** The map with `side` as the thread last open beside `main` (none: it was closed), the least recently changed dropped past the limit. */
export function withOpenSide(map: Record<string, string>, main: string, side: string | null): Record<string, string> {
  const { [main]: _was, ...rest } = map;
  return Object.fromEntries([...Object.entries(rest), ...(side ? [[main, side] as const] : [])].slice(-OPEN_SIDE_KEEP));
}
const openSides = (): Record<string, string> => { try { const v = JSON.parse(localStorage.getItem(OPEN_SIDE) ?? "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } };
/** Which side thread (at any depth) was open beside a conversation when you left it, in this browser. */
export const lastOpenSide = (main: string): string | null => { const v = openSides()[main]; return typeof v === "string" ? v : null; };
export const rememberOpenSide = (main: string, side: string | null) => { try { localStorage.setItem(OPEN_SIDE, JSON.stringify(withOpenSide(openSides(), main, side))); } catch { /* private mode: not remembered */ } };

/** When a conversation last moved, as short as it can be said: "now", "14:05", "Tue", "9 Mar". */
export function shortWhen(t: number, now = Date.now()): string {
  if (now - t < 60_000) return "now";
  if (t >= startOfDay(now)) return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (t >= addDays(startOfDay(now), -6)) return new Date(t).toLocaleDateString([], { weekday: "short" });
  return new Date(t).toLocaleDateString([], { day: "numeric", month: "short" });
}
