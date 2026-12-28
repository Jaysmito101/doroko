import type { ServerWebSocket } from "bun";
import type { BrowserRoute, DashEvent } from "../shared/protocol.ts";
import type { PqSession } from "../shared/pqc.ts";
import { authorized } from "./auth.ts";
import { db } from "./db.ts";

/**
 * The authenticated dashboard websocket carries dashboard API requests and says which devices come and go. Changes in a workspace come
 * from the device itself, over the tab's own channel to it.
 */
export type DashData = { kind: "dash"; network?: { name: string; routes: BrowserRoute[] }; root: string; ua: string; challenge?: string; userId: string; principalId: string; ip: string; e2e?: PqSession; e2ePending?: boolean; tx?: Promise<void>; rx?: Promise<void> };
type Sock = ServerWebSocket<DashData>;

const MAX_SOCKS_PER_USER = 6;
const socks = new Set<Sock>();


export function connectedBrowsers(userId: string, current: string) {
  const groups = new Map<string, { id: string; name: string; tabs: number; current: boolean; routes: BrowserRoute[] }>();
  for (const socket of socks) {
    if (socket.data.userId !== userId || !socket.data.e2e || socket.readyState !== 1) continue;
    let group = groups.get(socket.data.principalId);
    if (!group) {
      const id = socket.data.principalId;
      const cred = db.query<{ label: string }, [string, string]>(
        "SELECT json_extract(cred, '$.label') AS label FROM account_creds WHERE user_id=? AND pk=?"
      ).get(userId, id);
      group = { id, name: cred?.label || "Browser", tabs: 0, current: id === current, routes: [] };
      groups.set(id, group);
    }
    group.tabs++;
    const report = socket.data.network;
    if (report?.name) group.name = report.name;
    if (report) group.routes.push(...report.routes);
  }
  return [...groups.values()];
}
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

export function openDash(ws: Sock) {
  const mine = [...socks].filter((s) => s.data.userId === ws.data.userId);
  while (mine.length >= MAX_SOCKS_PER_USER) mine.shift()!.close(4000, "too many tabs"); // oldest goes

  socks.add(ws);
}

export const closeDash = (ws: Sock) => { socks.delete(ws); };

/** A device came online or went offline: tell its owner's dashboards. */
export function broadcastOnline(dev: string, online: boolean) {
  const row = db.query<{ owner_id: string }, [string]>("SELECT owner_id FROM devices WHERE id = ?").get(dev);
  if (!row) return;
  for (const s of socks) if (s.data.userId === row.owner_id) sendDash(s, { t: "online", dev, online });
}

/** Remove revoked browsers even if they only receive events. */
export function revalidate() {
  for (const s of [...socks]) {
    if (!authorized(s.data.root, s.data.principalId)) {
      closeDash(s);
      try { s.close(4003, "session ended"); } catch {}
    }
  }
}
