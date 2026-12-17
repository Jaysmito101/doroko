import type { CalEvent, Job } from "../../shared/calendar.ts";

/** The calendar's pure parts: which days an event falls on, the month grid, and how times read. */

export const ACTIVE = new Set<Job["state"]>(["queued", "waiting", "delivering", "running"]);

const two = (n: number) => String(n).padStart(2, "0");
/** A local day as "2026-03-09" (sorts as text). */
export const dayKey = (t: number | Date) => { const d = new Date(t); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
export const startOfDay = (t: number | Date) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
/** Calendar days, not 24-hour steps: right across daylight-saving changes. */
export const addDays = (t: number, n: number) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };

const push = <T>(m: Map<string, T[]>, k: string, v: T) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };

/** One event on one day: its first time that day, and how many times it runs (a task every 5 minutes is one row, not 288). */
export type Slot = { event: CalEvent; at: number; count: number };

/** Upcoming runs from `from` (inclusive) to `to` (exclusive), by day. Paused events and past times are left out. */
export function upcoming(events: CalEvent[], from: number, to: number): Map<string, Slot[]> {
  const days = new Map<string, Slot[]>();
  for (const event of events) {
    if (!event.enabled || event.nextAt === null) continue;
    if (!event.every) {
      if (event.nextAt >= from && event.nextAt < to) push(days, dayKey(event.nextAt), { event, at: event.nextAt, count: 1 });
      continue;
    }
    const step = event.every * 60_000;
    let at = event.nextAt < from ? event.nextAt + Math.ceil((from - event.nextAt) / step) * step : event.nextAt;
    while (at < to) { // a day at a time
      const end = Math.min(to, addDays(startOfDay(at), 1));
      const count = Math.max(1, Math.ceil((end - at) / step));
      push(days, dayKey(at), { event, at, count });
      at += count * step;
    }
  }
  for (const s of days.values()) s.sort((a, b) => a.at - b.at);
  return days;
}

export const jobTime = (j: Job) => j.startedAt ?? j.endedAt ?? j.createdAt;
/** What already ran (or failed), by day, newest first. */
export function history(jobs: Job[]): Map<string, Job[]> {
  const days = new Map<string, Job[]>();
  for (const j of jobs) if (!ACTIVE.has(j.state)) push(days, dayKey(jobTime(j)), j);
  for (const l of days.values()) l.sort((a, b) => jobTime(b) - jobTime(a));
  return days;
}

/** The weeks of a month, Monday first, as the starts of their days (whole weeks). */
export function monthGrid(year: number, month: number): number[][] {
  const first = new Date(year, month, 1), lead = (first.getDay() + 6) % 7, weeks: number[][] = [];
  let d = addDays(first.getTime(), -lead);
  do { weeks.push(Array.from({ length: 7 }, (_, i) => addDays(d, i))); d = addDays(d, 7); } while (new Date(d).getMonth() === month);
  return weeks;
}

export const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** "Today", "Tomorrow", "Yesterday", else "Mon, 9 Mar". */
export function dayLabel(t: number, now = Date.now()): string {
  const k = dayKey(t), today = startOfDay(now);
  if (k === dayKey(today)) return "Today";
  if (k === dayKey(addDays(today, 1))) return "Tomorrow";
  if (k === dayKey(addDays(today, -1))) return "Yesterday";
  return new Date(t).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}

export function everyText(min: number): string {
  const unit = (n: number, one: string) => (n === 1 ? `every ${one}` : `every ${n} ${one}s`);
  if (min % 10080 === 0) return unit(min / 10080, "week");
  if (min % 1440 === 0) return unit(min / 1440, "day");
  if (min % 60 === 0) return unit(min / 60, "hour");
  return `every ${min} min`;
}

/** A datetime-local field's value for a time, in the browser's own time zone. */
export const localInput = (t: number) => { const d = new Date(t); return `${dayKey(t)}T${two(d.getHours())}:${two(d.getMinutes())}`; };
