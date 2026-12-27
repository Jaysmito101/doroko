import { useEffect, useState } from "preact/hooks";

// What is new since this browser last showed it: a time per conversation id in localStorage, nothing else. Direct messages count the same.
const PREFIX = "doroko-chat-seen-", SINCE = "doroko-unread-since";
const changed = new Set<() => void>();
const read = (key: string) => { try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; } };
const write = (key: string, at: number) => { try { localStorage.setItem(key, String(at)); } catch { /* private mode */ } };

export const seenAt = (thread: string) => read(PREFIX + thread);
export function markSeen(thread: string, at = Date.now()) { write(PREFIX + thread, at); for (const f of changed) f(); }

type Item = { id: string; updatedAt: number; running?: boolean; turns?: number };
/** Something arrived after you last had it open. Not while it is still being written, and nothing from before this browser kept track. */
export function isNew(t: Item, since: number, seen: (id: string) => number = seenAt, floor = 0): boolean {
  return !t.running && t.turns !== 0 && t.updatedAt > Math.max(since, floor, seen(t.id));
}
/** A conversation counts with its side threads, until you open either. */
export const chatIsNew = (t: Item & { threads?: Item[] }, since: number, seen: (id: string) => number = seenAt) => isNew(t, since, seen) || !!t.threads?.some((k) => isNew(k, since, seen, seen(t.id)));

/** The time this browser began to keep track. Draws again when something was read, here or in another tab. */
export function useUnread(): number {
  const [, draw] = useState(0);
  const [since] = useState(() => { const had = read(SINCE); if (had) return had; const now = Date.now(); write(SINCE, now); return now; });
  useEffect(() => {
    const f = () => draw((n) => n + 1), other = (e: StorageEvent) => { if (e.key?.startsWith(PREFIX)) f(); };
    changed.add(f); addEventListener("storage", other);
    return () => { changed.delete(f); removeEventListener("storage", other); };
  }, []);
  return since;
}
