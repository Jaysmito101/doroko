import { hit } from "./ratelimit.ts";
import { parseRelayChoice } from "../shared/turn.ts";
import { validateRpc } from "../shared/rpc.ts";
import { noteRelayChoice, relayChoice, relayOn } from "./relaychoice.ts";

/**
 * What a device may ask of the server: to be introduced to another of the account's devices when they do not find each other themselves
 * (daemon/peer.ts), and whether this server may carry what they say. The server knows the devices connected to it right now and no others:
 * which there are, tasks and conversations are the devices' own business.
 */
export type RpcResult = { ok: boolean; result?: unknown; error?: string };
/** A connected device that showed a credential of its account. */
export type Peer = { owner: string; id: string; name: string; idpk: string };
type Deps = {
  call(to: Peer, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<RpcResult>;
  /** The account's connected devices. */
  online(owner: string): Peer[];
  /** The owner's choice about this server's relay changed. */
  relayChanged?(owner: string): void;
};
let deps: Deps | null = null;
export function initDeviceRequests(d: Deps | null) { deps = d; }

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const shown = ({ id, name, idpk }: Peer) => ({ id, name, idpk });

// ---------------- requests from devices ----------------
export async function deviceRequest(from: Peer, method: string, params: unknown): Promise<unknown> {
  if (!deps) throw new Error("server starting");
  const me = `${from.owner}/${from.id}`, others = deps.online(from.owner).filter((d) => d.id !== from.id);
  const p = params && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
  const target = () => {
    if (typeof p.to !== "string" || !ID.test(p.to) || p.to === from.id) throw new Error("no such device on this account");
    const t = others.find((d) => d.id === p.to);
    if (!t) throw new Error("that device is offline");
    return t;
  };
  switch (method) {
    // ---- end-to-end encrypted channels between this account's devices (daemon/peer.ts) ----
    // The server is only the post office: it checks that both devices belong to the same account, is told nothing about what is inside, and
    // forwards opaque blobs. Neither side trusts it: each device signs its half of the handshake with a key the server does not have.
    case "peer.roster": {
      if (!hit(`peer-roster:${me}`, 12, 60_000)) throw new Error("slow down");
      return others.sort((a, b) => a.id < b.id ? -1 : 1).slice(0, 200).map(shown);
    }
    case "peer.key": { // another connected device of this account: its id, name and public key (the asker checks it against what it remembers)
      if (!hit(`peer-key:${me}`, 120, 60_000)) throw new Error("slow down");
      const name = typeof p.name === "string" && p.name.length <= 100 ? p.name.toLowerCase() : null;
      const rows = typeof p.id === "string" ? others.filter((d) => d.id === p.id) : name !== null ? others.filter((d) => d.name.toLowerCase() === name) : [];
      if (rows.length !== 1) throw new Error(rows.length ? `more than one device is named "${String(p.name).slice(0, 60)}"` : "no such device on this account is online");
      return shown(rows[0]!);
    }
    case "peer.open": {
      if (!hit(`peer-open:${me}`, 120, 3600_000)) throw new Error("at most 120 encrypted channels per hour from one device");
      const t = target();
      const valid = validateRpc("peer.open", { from: from.id, offer: p.offer, sig: p.sig, pq: p.pq, cred: p.cred }); // its shape only: the device checks it
      if (!valid) throw new Error("invalid channel request");
      const r = await deps.call(t, "peer.open", valid, 30_000);
      if (!r.ok) throw new Error(r.error === "invalid request" ? `${t.name} runs an older Doroko without encrypted channels` : r.error ?? "failed");
      return r.result;
    }
    case "peer.rpc": {
      if (!hit(`peer-rpc:${me}`, 600, 3600_000)) throw new Error("slow down");
      const t = target();
      const valid = validateRpc("peer.rpc", { from: from.id, env: p.env });
      if (!valid) throw new Error("invalid channel message");
      const r = await deps.call(t, "peer.rpc", valid, 170_000);
      if (!r.ok) throw new Error(r.error ?? "failed");
      return r.result;
    }
    case "relay": { // whether this server may carry a channel to another of the owner's devices (server/relay.ts); `mine`: the choice as the device keeps it
      if (!hit(`relay:${me}`, 30, 60_000)) throw new Error("slow down");
      const mine = parseRelayChoice(p.mine);
      if (mine && noteRelayChoice(from.owner, mine)) deps.relayChanged?.(from.owner);
      return { on: relayOn(from.owner), choice: relayChoice(from.owner) };
    }
    default: throw new Error("unknown request");
  }
}
