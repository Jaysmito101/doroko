import type { ThreadSummary } from "../../shared/agentchat.ts";
import { addDays, startOfDay } from "../calendar/model.ts";

/** A conversation counts as working, or as needing you, when it or any of its side threads does. */
export const busy = (t: ThreadSummary) => !!t.running || !!t.limitWait || !!t.threads?.some((k) => k.running);
export const asking = (t: ThreadSummary) => !!t.waiting || !!t.threads?.some((k) => k.waiting);

/** When a conversation last had a message, one in any of its side threads included. */
export const movedAt = (t: ThreadSummary) => Math.max(t.at ?? t.updatedAt, ...(t.threads ?? []).filter((k) => k.turns !== 0).flatMap((k) => [k.at ?? k.updatedAt, ...(k.below ?? []).map((b) => b.at)]));

/** The section of the conversations that were put away. */
export const RESOLVED = "Resolved";

const TOP = ["Needs you", "New", "Working"];
/** What wants your attention comes first, however old it is: 0 a question for you, 1 something you have not read, 2 working, 3 the rest, 4 put away. */
const rank = <T extends ThreadSummary>(t: T, fresh: (t: T) => boolean) => asking(t) ? 0 : fresh(t) ? 1 : busy(t) ? 2 : t.resolved ? 4 : 3;
/** In the order of the list: by what wants attention, then the latest message first. */
export function orderThreads<T extends ThreadSummary>(threads: T[], fresh: (t: T) => boolean = () => false): T[] {
  return threads.map((t) => [rank(t, fresh), movedAt(t), t] as const).sort((a, b) => a[0] - b[0] || b[1] - a[1] || (a[2].id < b[2].id ? -1 : 1)).map(([, , t]) => t);
}
/** The conversation list, in sections: what wants your attention, then by age, then the resolved ones. `q` keeps the ones containing every typed word. */
export function groupThreads<T extends ThreadSummary>(threads: T[], q = "", now = Date.now(), fresh: (t: T) => boolean = () => false): [string, T[]][] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const today = startOfDay(now), yesterday = addDays(today, -1), week = addDays(today, -7);
  const groups: [string, T[]][] = [...TOP, "Today", "Yesterday", "Last 7 days", "Older", RESOLVED].map((name) => [name, []]);
  for (const t of orderThreads(threads, fresh)) {
    const text = `${t.title} ${t.preview ?? ""}`.toLowerCase();
    if (!words.every((w) => text.includes(w))) continue;
    const at = movedAt(t), r = rank(t, fresh);
    groups[r < 3 ? r : r === 4 ? 7 : at >= today ? 3 : at >= yesterday ? 4 : at >= week ? 5 : 6]![1].push(t);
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
const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }), weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" }), date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }); // making one is slow
export function shortWhen(t: number, now = Date.now()): string {
  if (now - t < 60_000) return "now";
  if (t >= startOfDay(now)) return clock.format(t);
  if (t >= addDays(startOfDay(now), -6)) return weekday.format(t);
  return date.format(t);
}
