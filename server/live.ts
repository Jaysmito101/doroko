import type { ServerWebSocket } from "bun";
import { MAX_WATCH, type DashEvent, type DashSubMsg } from "../shared/protocol.ts";
import type { PqSession } from "../shared/pqc.ts";
import { config } from "./config.ts";
import { db } from "./db.ts";

/**
 * The authenticated dashboard websocket carries dashboard API and RPC requests/responses alongside live change hints.
 * Workspace watch events remain content-free; device results only go to the dashboard socket that made the request.
 */
export type DashData = { kind: "dash"; userId: string; idHash: string; ip: string; subs: Set<string>; e2e?: PqSession; e2ePending?: boolean; tx?: Promise<void>; rx?: Promise<void> };
type Sock = ServerWebSocket<DashData>;

const MAX_SOCKS_PER_USER = 6;
const socks = new Set<Sock>();
const connectionIds = new WeakMap<Sock, string>();

export function connectedBrowsers(userId: string, current: string) {
  const groups = new Map<string, { id: string; name: string; tabs: number; current: boolean }>();
  const session = db.query<{ client_pk: string; ua: string }, [string, string]>(
    "SELECT client_pk, ua FROM sessions WHERE id_hash = ? AND user_id = ? AND client_pk IS NOT NULL");
  for (const socket of socks) {
    if (socket.data.userId !== userId || !socket.data.e2e || socket.readyState !== 1) continue;
    const row = session.get(socket.data.idHash, userId);
    if (!row) continue;
    let group = groups.get(row.client_pk);
    if (!group) {
      const ua = row.ua;
      const name = /Edg(A|iOS)?\//.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" :
        /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Browser";
      group = { id: connectionIds.get(socket)!, name, tabs: 0, current: false };
      groups.set(row.client_pk, group);
    }
    group.tabs++;
    group.current ||= socket.data.idHash === current;
  }
  return [...groups.values()];
}
const key = (dev: string, ws: string) => dev + "/" + ws;

const owns = (userId: string, dev: string) => !!db.query("SELECT 1 FROM devices WHERE id = ? AND owner_id = ?").get(dev, userId);
export const sendDash = (s: Sock, e: DashEvent) => {
  if (e.t === "e2e_open") {
    try { s.send(JSON.stringify(e)); } catch {}
    return;
  }
  const sess = s.data.e2e;
  if (!sess || e.t === "e2e") return;
  const run = async () => {
    try {
      const env = await sess.encrypt("s", e);
      if (s.data.e2e === sess) s.send(JSON.stringify({ t: "e2e", ...env }));
    } catch {}
  };
  s.data.tx = (s.data.tx ?? Promise.resolve()).then(run, run);
};

/** Workspaces on `dev` that any connected dashboard is looking at. */
export function watchedFor(dev: string): string[] {
  const out = new Set<string>();
  for (const s of socks) for (const k of s.data.subs) if (k.startsWith(dev + "/")) out.add(k.slice(dev.length + 1));
  return [...out].slice(0, MAX_WATCH);
}

export function openDash(ws: Sock) {
  const mine = [...socks].filter((s) => s.data.userId === ws.data.userId);
  while (mine.length >= MAX_SOCKS_PER_USER) mine.shift()!.close(4000, "too many tabs"); // oldest goes
  connectionIds.set(ws, crypto.randomUUID());
  socks.add(ws);
}

/** Returns the devices whose watch list changed, so the caller can tell them. */
export function closeDash(ws: Sock): string[] {
  if (!socks.delete(ws)) return [];
  return [...ws.data.subs].map((k) => k.split("/")[0]!);
}

export function onDashMessage(ws: Sock, m: DashSubMsg): string[] {
  const before = new Set(ws.data.subs);
  const next = new Set<string>();
  for (const i of m.items) if (owns(ws.data.userId, i.dev)) next.add(key(i.dev, i.ws)); // devices that are not yours are silently ignored
  ws.data.subs = next;
  const touched = new Set<string>();
  for (const k of [...before, ...next]) if (before.has(k) !== next.has(k)) touched.add(k.split("/")[0]!);
  return [...touched];
}

/** A device came online or went offline: tell its owner's dashboards. */
export function broadcastOnline(dev: string, online: boolean) {
  const row = db.query<{ owner_id: string }, [string]>("SELECT owner_id FROM devices WHERE id = ?").get(dev);
  if (!row) return;
  for (const s of socks) if (s.data.userId === row.owner_id) sendDash(s, { t: "online", dev, online });
}


/** The account calendar or an agent queue changed: tell this user's dashboards to reload it (coalesced). */
const calTimers = new Map<string, ReturnType<typeof setTimeout>>();
export function broadcastCal(userId: string) {
  if (calTimers.has(userId)) return;
  calTimers.set(userId, setTimeout(() => { calTimers.delete(userId); for (const s of socks) if (s.data.userId === userId) sendDash(s, { t: "cal" }); }, 300));
}

/** A device reported a change in a workspace: tell the dashboards watching it. */
export function relayChange(dev: string, ws: string, ev: "fs" | "git" | "chat" | "continuous" | "notes") {
  const k = key(dev, ws);
  for (const s of socks) if (s.data.subs.has(k)) sendDash(s, { t: "changed", dev, ws, ev });
}

/** Drop sockets whose session has ended (logout, expiry, key revocation, user removed). Does not extend the session. */
export function revalidate(): string[] {
  const touched: string[] = [];
  const now = Date.now();
  for (const s of [...socks]) {
    const row = db.query<{ created_at: number; last_seen: number }, [string]>("SELECT created_at, last_seen FROM sessions WHERE id_hash = ?").get(s.data.idHash);
    if (!row || now - row.created_at > config.sessionAbsoluteMs || now - row.last_seen > config.sessionIdleMs) {
      touched.push(...closeDash(s));
      try { s.close(4003, "session ended"); } catch {}
    }
  }
  return touched;
}
