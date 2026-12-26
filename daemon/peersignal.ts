import { credValid } from "../shared/account.ts";
import type { PeerLink, PeerNode } from "./peer.ts";

export async function acceptSignal(node: PeerNode, from: string, kind: string, body: unknown, path?: string[]) {
  const a = node.opts.account?.();
  if (!a || a.revoked?.revoked.includes(a.cred.pk) || !/^[\w-]{1,32}$/.test(from)) throw Error("unauthorized");
  if (kind === "open") {
    const b = body as Parameters<PeerLink["open"]>[1];
    if (!credValid(b?.cred, a.acct, "device", a.revoked, a.pqRoot?.pk ?? null) || b.cred.dev !== from) throw Error("invalid peer");
    const name = node.opts.pins.list().find(p => p.id === from)?.name ?? from;
    return node.handleOpen({ ...b, from }, { id: from, name, idpk: b.cred.pk });
  }
  return node.handleRpc({ from, env: body as Parameters<PeerLink["rpc"]>[1] }, path);
}
