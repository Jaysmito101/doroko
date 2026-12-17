import type { ThreadSummary } from "../../shared/agentchat.ts";
import { addDays, startOfDay } from "../calendar/model.ts";

/** The conversation list, in sections: what is running (waiting for you first), then by age. `q` keeps the ones containing every typed word. */
export function groupThreads(threads: ThreadSummary[], q = "", now = Date.now()): [string, ThreadSummary[]][] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const today = startOfDay(now), yesterday = addDays(today, -1), week = addDays(today, -7);
  const groups: [string, ThreadSummary[]][] = [["Active", []], ["Today", []], ["Yesterday", []], ["Last 7 days", []], ["Older", []]];
  for (const t of [...threads].sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting) || b.updatedAt - a.updatedAt)) {
    const text = `${t.title} ${t.preview ?? ""}`.toLowerCase();
    if (!words.every((w) => text.includes(w))) continue;
    groups[t.running ? 0 : t.updatedAt >= today ? 1 : t.updatedAt >= yesterday ? 2 : t.updatedAt >= week ? 3 : 4]![1].push(t);
  }
  return groups.filter(([, l]) => l.length);
}

/** When a conversation last moved, as short as it can be said: "now", "14:05", "Tue", "9 Mar". */
export function shortWhen(t: number, now = Date.now()): string {
  if (now - t < 60_000) return "now";
  if (t >= startOfDay(now)) return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (t >= addDays(startOfDay(now), -6)) return new Date(t).toLocaleDateString([], { weekday: "short" });
  return new Date(t).toLocaleDateString([], { day: "numeric", month: "short" });
}
