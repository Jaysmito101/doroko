// Pure helpers for the log viewer (no UI imports, so they are unit-tested).

export type Level = "info" | "warn" | "error";
export type LogRow = { seq: number; ts: number; level: Level; msg: string };

const p2 = (n: number) => String(n).padStart(2, "0");

/** 24h local clock, e.g. "04:25:01". */
export const clock = (ts: number) => { const d = new Date(ts); return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; };

/** Local date + time, e.g. "2026-11-17 04:25:01" (used in copied/downloaded text and tooltips). */
export const stamp = (ts: number) => { const d = new Date(ts); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${clock(ts)}`; };

export const sameDay = (a: number, b: number) => { const x = new Date(a), y = new Date(b); return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate(); };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Today", "Yesterday", or "Mon 17 Nov" (with the year when it is not this year). */
export function dayLabel(ts: number, now = Date.now()): string {
  if (sameDay(ts, now)) return "Today";
  if (sameDay(ts, now - 86_400_000)) return "Yesterday";
  const d = new Date(ts);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === new Date(now).getFullYear() ? "" : " " + d.getFullYear()}`;
}

/** Plain-text rendering of entries, one per line (what Copy and Download produce). */
export const toText = (rows: LogRow[]) => rows.map((r) => `${stamp(r.ts)}  ${r.level.toUpperCase().padEnd(5)} ${r.msg}`).join("\n") + (rows.length ? "\n" : "");

/** Splits `text` into segments, flagging the ones that match `q` (case-insensitive substring; no regex, so any query is safe). */
export function splitMatch(text: string, q: string): { text: string; hit: boolean }[] {
  if (!q) return [{ text, hit: false }];
  const out: { text: string; hit: boolean }[] = [];
  const lower = text.toLowerCase(), needle = q.toLowerCase();
  let at = 0;
  for (;;) {
    const i = lower.indexOf(needle, at);
    if (i < 0) break;
    if (i > at) out.push({ text: text.slice(at, i), hit: false });
    out.push({ text: text.slice(i, i + needle.length), hit: true });
    at = i + needle.length;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out.length ? out : [{ text, hit: false }];
}

/** Merges pages of entries: de-duplicated by seq, always oldest to newest. */
export function mergeRows(existing: LogRow[], incoming: LogRow[]): LogRow[] {
  const seen = new Map<number, LogRow>();
  for (const r of existing) seen.set(r.seq, r);
  for (const r of incoming) seen.set(r.seq, r);
  return [...seen.values()].sort((a, b) => a.seq - b.seq);
}

/** True when the scroller is (nearly) at the bottom: new entries should keep it pinned there. */
export const nearBottom = (scrollTop: number, clientHeight: number, scrollHeight: number, slack = 48) => scrollHeight - (scrollTop + clientHeight) <= slack;
