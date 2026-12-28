import { audit } from "./audit.ts";
import { db } from "./db.ts";
import { hit } from "./ratelimit.ts";
import { validateRpc } from "../shared/rpc.ts";
import { iceFor, relayOn } from "./turn.ts";

/**
 * What a device may ask of the server: to be introduced to another of the account's devices when they do not find each other themselves
 * (daemon/peer.ts), and the account's relay settings. Which devices there are, tasks and conversations are the devices' own business.
 */
export type RpcResult = { ok: boolean; result?: unknown; error?: string };
type Deps = {
  call(dev: string, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<RpcResult>;
  online(dev: string): boolean;
};
let deps: Deps | null = null;
export function initDeviceRequests(d: Deps | null) { deps = d; }

const deviceRow = (dev: string) => db.query<{ owner_id: string; name: string; protocol: number }, [string]>("SELECT owner_id, name, protocol FROM devices WHERE id = ?").get(dev);

// ---------------- requests from devices ----------------
export async function deviceRequest(deviceId: string, method: string, params: unknown): Promise<unknown> {
  const dev = deviceRow(deviceId);
  if (!dev) throw new Error("unknown device");
  const p = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
  switch (method) {
    // ---- end-to-end encrypted channels between this account's devices (daemon/peer.ts) ----
    // The server is only the post office: it checks that both devices belong to the same account, is told nothing about what is inside, and
    // forwards opaque blobs. Neither side trusts it: each device signs its half of the handshake with a key the server does not have.
    case "peer.roster": {
      if (!hit(`peer-roster:${deviceId}`, 12, 60_000)) throw new Error("slow down");
      if (!deps) throw new Error("server starting");
      const rows = db.query<{ id: string; idpk: string; name: string }, [string]>(
        "SELECT id, idpk, name FROM devices WHERE owner_id = ? AND length(idpk) = 64 ORDER BY id LIMIT 200"
      ).all(dev.owner_id);
      return rows.filter(d => d.id !== deviceId && deps!.online(d.id));
    }
    case "peer.key": { // another device of this account: its id, name and the public key it reported (the asker checks it against what it remembers)
      if (!hit(`peer-key:${deviceId}`, 120, 60_000)) throw new Error("slow down");
      const rows = typeof p.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.id)
        ? db.query<{ id: string; name: string; idpk: string }, [string, string]>("SELECT id, name, idpk FROM devices WHERE owner_id = ? AND id = ?").all(dev.owner_id, p.id)
        : typeof p.name === "string" && p.name.length <= 100
          ? db.query<{ id: string; name: string; idpk: string }, [string, string]>("SELECT id, name, idpk FROM devices WHERE owner_id = ? AND name = ? COLLATE NOCASE").all(dev.owner_id, p.name)
          : [];
      if (rows.length !== 1) throw new Error(rows.length ? `more than one device is named "${String(p.name).slice(0, 60)}"` : "no such device on this account");
      return rows[0]!;
    }
    case "peer.open": {
      if (!hit(`peer-open:${deviceId}`, 120, 3600_000)) throw new Error("at most 120 encrypted channels per hour from one device");
      const to = typeof p.to === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.to) ? p.to : "";
      const t = to ? db.query<{ id: string; name: string }, [string, string]>("SELECT id, name FROM devices WHERE id = ? AND owner_id = ?").get(to, dev.owner_id) : null;
      if (!t || t.id === deviceId) throw new Error("no such device on this account");
      if (!deps!.online(t.id)) throw new Error(`${t.name} is offline`);
      const valid = validateRpc("peer.open", { from: deviceId, offer: p.offer, sig: p.sig, pq: p.pq, cred: p.cred }); // its shape only: the device checks it
      if (!valid) throw new Error("invalid channel request");
      audit(dev.owner_id, "peer_channel_opened", `${dev.name} opened an encrypted channel to ${t.name}`.slice(0, 200)); // that it happened, never what is in it
      const r = await deps!.call(t.id, "peer.open", valid, 30_000);
      if (!r.ok) throw new Error(r.error === "invalid request" ? `${t.name} runs an older Doroko without encrypted channels` : r.error ?? "failed");
      return r.result;
    }
    case "peer.rpc": {
      if (!hit(`peer-rpc:${deviceId}`, 600, 3600_000)) throw new Error("slow down");
      const to = typeof p.to === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.to) ? p.to : "";
      const t = to ? db.query<{ id: string; name: string }, [string, string]>("SELECT id, name FROM devices WHERE id = ? AND owner_id = ?").get(to, dev.owner_id) : null;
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
    case "relay": { // whether this server may carry a channel to another of the owner's devices (server/relay.ts)
      if (!hit(`relay:${deviceId}`, 30, 60_000)) throw new Error("slow down");
      return { on: relayOn(dev.owner_id) };
    }
    case "device.audit": { // update / integrity events reported by a device (allowlisted event names only)
      const ALLOWED = new Set(["update_signature_failed", "update_success", "update_rollback", "release_key_changed"]);
      if (typeof p.event !== "string" || !ALLOWED.has(p.event)) throw new Error("invalid audit event");
      const detail = typeof p.detail === "string" ? p.detail.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 180) : "";
      audit(dev.owner_id, p.event, `${dev.name}: ${detail}`.slice(0, 200));
      return { ok: true };
    }
    default: throw new Error("unknown request");
  }
}
