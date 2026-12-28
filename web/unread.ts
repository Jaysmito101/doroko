import { useEffect, useState } from "preact/hooks";
import { api, rpc } from "./api.ts";

/**
 * What is new since you last had it open, on any of your browsers: a time per conversation id. This browser keeps its own copy (so it is
 * there at once, and offline) and shares it through your devices, which merge them by the latest. Direct messages count the same.
 * Times are those of the messages themselves, as the device that has the conversation wrote them: clocks that disagree change nothing.
 */
const PREFIX = "doroko-chat-seen-", SINCE = "doroko-unread-since";
const changed = new Set<() => void>(), emit = () => { for (const f of changed) f(); };
const read = (key: string) => { try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; } };
const write = (key: string, at: number) => { try { localStorage.setItem(key, String(at)); } catch { /* private mode */ } };

export const seenAt = (thread: string) => read(PREFIX + thread);
export function markSeen(thread: string, at: number) {
  if (at <= seenAt(thread)) return;
  write(PREFIX + thread, at); emit();
  waiting.set(thread, at); clearTimeout(timer); timer = setTimeout(() => void share(), 600);
}

// ---------------- between browsers ----------------
type Seen = { since?: number; at: Record<string, number> };
const waiting = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | undefined, told = false, sharing = false, again = false;
/** Everything this browser knows, for the first time it talks to the devices. */
function known(): Record<string, number> {
  const all: [string, number][] = [];
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i)!; if (k.startsWith(PREFIX) && /^[0-9a-f]{16}$/.test(k.slice(PREFIX.length))) all.push([k.slice(PREFIX.length), Math.round(read(k))]); } } catch { /* private mode */ }
  return Object.fromEntries(all.filter(([, at]) => at > 0).sort((a, b) => b[1] - a[1]).slice(0, 400));
}
/** Take over what another browser has read. Returns whether anything changed. */
export function adopt(s: Seen): boolean {
  let any = false;
  for (const [id, at] of Object.entries(s.at ?? {})) if (at > seenAt(id)) { write(PREFIX + id, at); any = true; }
  const since = read(SINCE);
  if (s.since && s.since < since) { write(SINCE, s.since); any = true; }
  if (any) emit();
  return any;
}
/** Tell every device that is on what was read here, and hear what was read elsewhere. */
async function share() {
  if (sharing) { again = true; return; }
  sharing = true;
  const sent = new Map(waiting), first = !told;
  try {
    const devices = await api<{ id: string; online: boolean }[]>("/api/devices");
    const ids = devices.ok ? devices.data.filter((d) => d.online).map((d) => d.id) : [], since = read(SINCE);
    const got = await Promise.all(ids.map((id) => rpc<Seen>(id, "chat.seen", { at: first ? known() : Object.fromEntries(sent), ...(since ? { since } : {}) }).catch(() => null)));
    for (const s of got) if (s) adopt(s);
    if (got.some(Boolean)) { told = true; for (const [id, at] of sent) if (waiting.get(id) === at) waiting.delete(id); }
  } catch { /* offline: with the next one */ }
  sharing = false;
  if (again) { again = false; void share(); }
}

type Item = { id: string; updatedAt: number; at?: number; running?: boolean; turns?: number };
/** Something arrived after you last had it open. Not while it is still being written, and nothing from before you kept track. */
export function isNew(t: Item, since: number, seen: (id: string) => number = seenAt, floor = 0): boolean {
  return !t.running && t.turns !== 0 && (t.at ?? t.updatedAt) > Math.max(since, floor, seen(t.id));
}
type Chat = Item & { threads?: (Item & { below?: { id: string; at: number }[] })[] };
/** A conversation counts with its side threads at any depth, until you open where it is new, or the conversation itself. */
export function chatIsNew(t: Chat, since: number, seen: (id: string) => number = seenAt): boolean {
  const main = seen(t.id);
  return isNew(t, since, seen) || !!t.threads?.some((k) => isNew(k, since, seen, main) || !k.running && k.below?.some((b) => b.at > Math.max(since, main, seen(b.id))));
}

/** The time you began to keep track. Draws again when something was read, here, in another tab or on another device. */
export function useUnread(): number {
  const [, draw] = useState(0);
  if (!read(SINCE)) write(SINCE, Date.now());
  const [fallback] = useState(() => Date.now());
  useEffect(() => {
    const f = () => draw((n) => n + 1), other = (e: StorageEvent) => { if (e.key?.startsWith(PREFIX)) f(); }, ask = () => { if (!document.hidden) void share(); };
    changed.add(f); addEventListener("storage", other); addEventListener("doroko:inbox", ask); document.addEventListener("visibilitychange", ask);
    ask();
    const every = setInterval(ask, 30_000);
    return () => { changed.delete(f); clearInterval(every); removeEventListener("storage", other); removeEventListener("doroko:inbox", ask); document.removeEventListener("visibilitychange", ask); };
  }, []);
  return read(SINCE) || fallback;
}
