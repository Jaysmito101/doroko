import type { DeviceNotice, InboxItem } from "./bridge.ts";
import { DESK_WS } from "./desk.ts";

/**
 * What a notification leads to, whether it needs the person, and whether it may make a sound: the same answers on the device that
 * sends it and in the browser that shows it.
 */
type About = Pick<DeviceNotice, "ws" | "kind" | "level" | "title" | "body"> & Partial<Pick<DeviceNotice, "thread" | "side" | "turn" | "ask" | "desk" | "chat" | "who" | "page" | "options" | "private">>;

/** Something that waits for the person: an open question, or a failure. */
export const needsYou = (n: Pick<About, "kind" | "level" | "ask">) => n.kind === "ask" ? !!n.ask : n.level === "error";
/** The conversation it came from: the last of its side threads, or the main one. */
export const threadOf = (n: Pick<About, "thread" | "side">) => n.side?.split(".").at(-1) || n.thread || "";

/** Where it leads: the exact message, in its thread, chat or direct message. */
export function noticeHref(n: Pick<InboxItem, "dev" | "ws" | "thread"> & Pick<About, "side" | "turn" | "desk" | "page">): string {
  const q = (o: Record<string, string | undefined>) => { const s = new URLSearchParams(Object.entries(o).filter(([, v]) => v) as [string, string][]).toString(); return s ? "?" + s : ""; };
  if (n.page === "devices" || n.ws === "system") return "#/devices";
  if (n.thread && (n.desk || n.ws === DESK_WS)) return "#/" + q({ dm: n.thread, m: n.turn });
  if (n.thread) return `#/c/${encodeURIComponent(n.dev)}/${encodeURIComponent(n.ws)}/${n.thread}${q({ side: n.side, m: n.turn })}`;
  return n.ws === DESK_WS ? "#/personalities" : `#/d/${encodeURIComponent(n.dev)}/w/${encodeURIComponent(n.ws)}/agent/chat`;
}
/** Alerts about the same chat replace each other; every question has its own. */
export const alertTag = (n: Pick<About, "ask" | "thread" | "ws">) => n.ask ? `doroko-ask-${n.ask}` : `doroko-chat-${n.thread || n.ws}`;

/** An agent's Markdown as the plain words a notification can show. */
export function plainWords(text: string, max: number): string {
  const s = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "").replace(/^[\s|:-]+$/gm, "").replace(/\*\*|__|`/g, "").replace(/\|/g, " ").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}
/** The words of an alert outside Doroko (it may appear on a lock screen). */
export function alertText(n: About): { title: string; body: string } {
  const chat = n.chat && n.chat !== n.title && !n.desk ? ` · ${n.chat}` : "";
  return { title: (n.title + chat).slice(0, 120), body: n.private ? "Open Doroko to see what it asks." : plainWords(n.body, 220) };
}

/** What a conversation may alert about. Not set: everything. */
export type AlertRule = "all" | "needed" | "mute";
export type AlertSettings = { quiet: string | null; chats: Record<string, "needed" | "mute">; push: { id: string; label: string }[] };
export const isRule = (v: unknown): v is AlertRule => v === "all" || v === "needed" || v === "mute";

/** What to do with a notification: leave it out, only list it, or alert as well. */
export function decide(n: Pick<About, "kind" | "level" | "ask">, rule: AlertRule = "all", quiet = false): "drop" | "list" | "alert" {
  const needs = n.kind === "ask" || n.level === "error";
  if (rule !== "all" && !needs) return "drop";
  return rule === "mute" || quiet ? "list" : "alert";
}

/** Quiet hours: "22:00-08:00 Europe/Berlin" (the time zone they were set in, so a device elsewhere keeps the same ones). */
const QUIET = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d) ([A-Za-z0-9_+\-/]{1,64})$/;
export function parseQuiet(v: unknown): { from: string; to: string; zone: string } | null {
  const m = typeof v === "string" ? QUIET.exec(v) : null;
  if (!m) return null;
  try { new Intl.DateTimeFormat("en-GB", { timeZone: m[5]! }); } catch { return null; }
  return { from: `${m[1]}:${m[2]}`, to: `${m[3]}:${m[4]}`, zone: m[5]! };
}
export function inQuiet(v: string | null | undefined, now = Date.now()): boolean {
  const q = parseQuiet(v);
  if (!q || q.from === q.to) return false;
  const at = new Intl.DateTimeFormat("en-GB", { timeZone: q.zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  return q.from < q.to ? at >= q.from && at < q.to : at >= q.from || at < q.to;
}

/** One browser that wants alerts while Doroko is closed. `key`: the private half of its own VAPID key. `by`: the browser's account key. */
export type PushTarget = { endpoint: string; p256dh: string; auth: string; pub: string; key: string; by: string; label: string };
const B64U = (n: number) => new RegExp(`^[A-Za-z0-9_-]{${n}}$`);
/** Only the push services browsers really use: the devices send to this address, so it must not lead anywhere else. */
export function pushEndpoint(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 1000) return null;
  try {
    const u = new URL(v), h = u.hostname;
    if (u.protocol !== "https:" || u.port || u.username || u.password || u.hash) return null;
    return h === "fcm.googleapis.com" || /^[a-z0-9.-]+\.(push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/.test(h) ? u.href : null;
  } catch { return null; }
}
export function parsePush(v: unknown): PushTarget | null {
  if (!v || typeof v !== "object") return null;
  const x = v as Record<string, unknown>, endpoint = pushEndpoint(x.endpoint);
  if (!endpoint || typeof x.p256dh !== "string" || !B64U(87).test(x.p256dh) || typeof x.auth !== "string" || !B64U(22).test(x.auth)
    || typeof x.pub !== "string" || !B64U(87).test(x.pub) || typeof x.key !== "string" || !B64U(43).test(x.key)
    || typeof x.by !== "string" || !/^[0-9a-f]{64}$/.test(x.by) || typeof x.label !== "string" || !/^[^\x00-\x1f\x7f]{1,60}$/u.test(x.label)) return null;
  return { endpoint, p256dh: x.p256dh, auth: x.auth, pub: x.pub, key: x.key, by: x.by, label: x.label };
}
