import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { loadIdentity, type Identity } from "./identity.ts";
import { configDir } from "./paths.ts";
import { PeerNode, PinStore, type PeerInfo, type PeerLink } from "./peer.ts";
import { makeHandlers } from "./peerhandlers.ts";
import { request, sendFrame } from "./uplink.ts";
import type { Logger } from "./log.ts";
import { state as accountState } from "./account.ts";

/** This daemon's one peer node: its identity, the keys it remembers, and the server as the relay it talks through. */
let log: Logger | null = null;
let id: Identity | null = null;
let n: PeerNode | null = null;
let pins: PinStore | null = null;

export const init = (logger: Logger) => { log = logger; };
export const identity = () => (id ??= loadIdentity(configDir()));
export const pinStore = () => (pins ??= new PinStore(join(configDir(), "peers.json")));

const link: PeerLink = {
  lookup: (who) => request<PeerInfo>("peer.key", who),
  open: (to, body) => request("peer.open", { to, ...body }, 30_000),
  rpc: (to, env) => request("peer.rpc", { to, env }, 170_000),
  frame: (to, env) => sendFrame(to, env),
};

export function node(): PeerNode {
  return (n ??= new PeerNode({ id: loadConfig().deviceId, identity: identity(), pins: pinStore(), link, handlers: makeHandlers(() => log ?? ({ info() {}, warn() {}, error() {} } as any)), logger: log ?? ({ info() {}, warn() {}, error() {} } as any), account: accountState }));
}
export function closeAll() { n?.closeAll(); }
/** For tests: stand in for the node. */
export function _setNode(x: PeerNode | null) { n = x; }
