import type { DeviceNotice } from "../shared/bridge.ts";
import type { CalEvent, Target } from "../shared/calendar.ts";
import type { DeviceJob } from "../shared/protocol.ts";
import type { Session } from "./auth.ts";
import { audit } from "./audit.ts";
import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import { hit } from "./ratelimit.ts";
import { validateRpc } from "../shared/rpc.ts";
import { iceFor } from "./turn.ts";

/**
 * What the server still does between devices: it is the post office for end-to-end encrypted channels between this account's devices
 * (daemon/peer.ts), and lists the account's devices (names, who is online) for an agent. Tasks, agent queues and handovers no longer live
 * here: each device keeps its own calendar (daemon/schedule.ts), the dashboard edits it over its direct encrypted channel, devices hand work
 * to each other over the encrypted device-to-device channel, and the dashboard moves conversations between devices itself.
 *
 * Tasks the server stored before can be read once by their owner (to move them to their devices) and then deleted.
 */
// the tables stay (read-only) until their owners have moved their tasks to their devices
db.run(`CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', prompt TEXT NOT NULL, target TEXT NOT NULL,
  at INTEGER NOT NULL, every INTEGER, next_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1,
  context_meta TEXT, context_text TEXT, created_by TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, runs INTEGER NOT NULL DEFAULT 0, last_run INTEGER
)`);
db.run(`CREATE TABLE IF NOT EXISTS calendar_jobs (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, event_id TEXT,
  kind TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL, target TEXT NOT NULL, dev TEXT NOT NULL,
  context_text TEXT, context_title TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL,
  last_error TEXT, thread TEXT, turn TEXT, priority INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, checked_at INTEGER NOT NULL DEFAULT 0
)`);

// ---------------- what the rest of the server gives this module ----------------
export type RpcResult = { ok: boolean; result?: unknown; error?: string };
type Deps = {
  call(dev: string, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<RpcResult>;
  online(dev: string): boolean;
  changed(userId: number): void;
  notice(dev: string, n: Omit<DeviceNotice, "t">): void;
};
let deps: Deps | null = null;
export function initCalendar(d: Deps, _tickMs = 0) { deps = d; }
export function stopCalendar() { deps = null; }
/** Older daemons still report the end of a job the server used to queue: there is nothing to do with it any more. */
export function jobReport(_deviceId: string, _m: DeviceJob) {}
export function deviceOnline(_deviceId: string) {}

const deviceRow = (dev: string) => db.query<{ owner_id: number; name: string; protocol: number }, [string]>("SELECT owner_id, name, protocol FROM devices WHERE id = ?").get(dev);

// ---------------- requests from devices ----------------
export async function deviceRequest(deviceId: string, method: string, params: unknown): Promise<unknown> {
  const dev = deviceRow(deviceId);
  if (!dev) throw new Error("unknown device");
  const p = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
  switch (method) {
    case "calendar.create": case "calendar.list": case "calendar.queue": case "calendar.cancel":
      throw new Error("tasks now live on each device: update Doroko on this device");
    // ---- end-to-end encrypted channels between this account's devices (daemon/peer.ts) ----
    // The server is only the post office: it checks that both devices belong to the same account, is told nothing about what is inside, and
    // forwards opaque blobs. Neither side trusts it: each device signs its half of the handshake with a key the server does not have.
    case "peer.roster": {
      if (!hit(`peer-roster:${deviceId}`, 12, 60_000)) throw new Error("slow down");
      if (!deps) throw new Error("server starting");
      const rows = db.query<{ id: string; idpk: string }, [number]>(
        "SELECT id, idpk FROM devices WHERE owner_id = ? AND length(idpk) = 64 ORDER BY id LIMIT 200"
      ).all(dev.owner_id);
      return rows.filter(d => d.id !== deviceId && deps!.online(d.id));
    }
    case "peer.key": { // another device of this account: its id, name and the public key it reported (the asker checks it against what it remembers)
      if (!hit(`peer-key:${deviceId}`, 120, 60_000)) throw new Error("slow down");
      const rows = typeof p.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.id)
        ? db.query<{ id: string; name: string; idpk: string }, [number, string]>("SELECT id, name, idpk FROM devices WHERE owner_id = ? AND id = ?").all(dev.owner_id, p.id)
        : typeof p.name === "string" && p.name.length <= 100
          ? db.query<{ id: string; name: string; idpk: string }, [number, string]>("SELECT id, name, idpk FROM devices WHERE owner_id = ? AND name = ? COLLATE NOCASE").all(dev.owner_id, p.name)
          : [];
      if (rows.length !== 1) throw new Error(rows.length ? `more than one device is named "${String(p.name).slice(0, 60)}"` : "no such device on this account");
      return rows[0]!;
    }
    case "peer.open": {
      if (!hit(`peer-open:${deviceId}`, 120, 3600_000)) throw new Error("at most 120 encrypted channels per hour from one device");
      const to = typeof p.to === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.to) ? p.to : "";
      const t = to ? db.query<{ id: string; name: string }, [string, number]>("SELECT id, name FROM devices WHERE id = ? AND owner_id = ?").get(to, dev.owner_id) : null;
      if (!t || t.id === deviceId) throw new Error("no such device on this account");
      if (!deps!.online(t.id)) throw new Error(`${t.name} is offline`);
      const valid = validateRpc("peer.open", { from: deviceId, offer: p.offer, sig: p.sig, cred: p.cred }); // its shape only: the device checks it
      if (!valid) throw new Error("invalid channel request");
      audit(dev.owner_id, "peer_channel_opened", `${dev.name} opened an encrypted channel to ${t.name}`.slice(0, 200)); // that it happened, never what is in it
      const r = await deps!.call(t.id, "peer.open", valid, 30_000);
      if (!r.ok) throw new Error(r.error === "invalid request" ? `${t.name} runs an older Doroko without encrypted channels` : r.error ?? "failed");
      return r.result;
    }
    case "peer.rpc": {
      if (!hit(`peer-rpc:${deviceId}`, 600, 3600_000)) throw new Error("slow down");
      const to = typeof p.to === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.to) ? p.to : "";
      const t = to ? db.query<{ id: string; name: string }, [string, number]>("SELECT id, name FROM devices WHERE id = ? AND owner_id = ?").get(to, dev.owner_id) : null;
      if (!t || t.id === deviceId) throw new Error("no such device on this account");
      if (!deps!.online(t.id)) throw new Error(`${t.name} is offline`);
      const valid = validateRpc("peer.rpc", { from: deviceId, env: p.env });
      if (!valid) throw new Error("invalid channel message");
      const r = await deps!.call(t.id, "peer.rpc", valid, 170_000);
      if (!r.ok) throw new Error(r.error ?? "failed");
      return r.result;
    }
    case "ice": { // short-lived TURN credentials, for a channel to another of the owner's devices when no direct path exists (server/turn.ts)
      if (!hit(`ice:${deviceId}`, 60, 60_000)) throw new Error("slow down");
      return iceFor(dev.owner_id);
    }
    case "device.audit": { // update / integrity events reported by a device (allowlisted event names only)
      const ALLOWED = new Set(["update_signature_failed", "update_success", "update_rollback", "release_key_changed"]);
      if (typeof p.event !== "string" || !ALLOWED.has(p.event)) throw new Error("invalid audit event");
      const detail = typeof p.detail === "string" ? p.detail.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 180) : "";
      audit(dev.owner_id, p.event, `${dev.name}: ${detail}`.slice(0, 200));
      return { ok: true };
    }
    case "devices.remote": { // the owner's devices (names, who is online); their workspaces come from each device over the encrypted channel
      if (!hit(`devices-remote:${deviceId}`, 30, 60_000)) throw new Error("slow down");
      if (!deps) throw new Error("the server is starting; try again shortly");
      audit(dev.owner_id, "devices_listed_by_agent", `${dev.name} listed the account's devices`.slice(0, 200));
      const rows = db.query<{ id: string; name: string; os: string; arch: string; version: string | null; last_seen: number | null }, [number]>("SELECT id, name, os, arch, version, last_seen FROM devices WHERE owner_id = ? ORDER BY name LIMIT 50").all(dev.owner_id);
      return rows.map((d) => ({ name: d.name, os: d.os, arch: d.arch, version: d.version ?? "", online: deps!.online(d.id), lastSeen: d.last_seen ?? 0, self: d.id === deviceId }));
    }
    default: throw new Error("unknown request");
  }
}

// ---------------- the dashboard: tasks the server stored before, to move them to their devices ----------------
type LegacyRow = { id: string; title: string; notes: string; prompt: string; target: string; at: number; every: number | null; next_at: number | null; enabled: number; context_meta: string | null; context_text: string | null; created_by: string };
export type LegacyTask = Pick<CalEvent, "id" | "title" | "notes" | "prompt" | "at" | "every" | "enabled"> & { target: Target; nextAt: number | null; context?: { dev: string; thread: string; title: string; text: string } };

export async function handleCalendar(req: Request, s: Session, path: string, ip: string): Promise<Response | null> {
  if (path === "/api/calendar/legacy" && req.method === "GET") {
    const rows = db.query<LegacyRow, [number]>("SELECT id, title, notes, prompt, target, at, every, next_at, enabled, context_meta, context_text, created_by FROM calendar_events WHERE user_id = ? ORDER BY at").all(s.userId);
    return json(rows.map((r): LegacyTask => {
      const meta = r.context_meta ? JSON.parse(r.context_meta) as { dev: string; thread: string; title: string } : null;
      return { id: r.id, title: r.title, notes: r.notes, prompt: r.prompt, target: JSON.parse(r.target), at: r.at, ...(r.every ? { every: r.every } : {}), nextAt: r.next_at, enabled: !!r.enabled,
        ...(meta && r.context_text ? { context: { dev: meta.dev, thread: meta.thread, title: meta.title, text: r.context_text } } : {}) };
    }));
  }
  if (path === "/api/calendar/legacy/clear" && req.method === "POST") { // the ones now on their devices: the server keeps no copy
    const b = await readJson(req);
    const ids: string[] = Array.isArray(b?.ids) ? b.ids.filter((x: unknown) => typeof x === "string" && /^[0-9a-f]{16}$/.test(x)).slice(0, 1000) : [];
    let n = 0;
    for (const id of ids) n += db.query("DELETE FROM calendar_events WHERE user_id = ? AND id = ?").run(s.userId, id).changes;
    if (!(db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM calendar_events WHERE user_id = ?").get(s.userId)!.n)) db.query("DELETE FROM calendar_jobs WHERE user_id = ?").run(s.userId);
    audit(s.userId, "calendar_moved_to_devices", `${n} task(s)`, ip);
    return json({ ok: true, removed: n });
  }
  if (path === "/api/calendar" || path.startsWith("/api/calendar/") || path === "/api/queue" || path.startsWith("/api/queue/") || path === "/api/handover")
    return err(410, "tasks, queues and handovers now live on your devices: reload the dashboard");
  return null;
}
