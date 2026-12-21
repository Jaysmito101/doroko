import { Mesh, type Roster } from "./mesh.ts";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { loadIdentity, type Identity } from "./identity.ts";
import { configDir } from "./paths.ts";
import { PeerNode, PinStore, type PeerInfo, type PeerLink } from "./peer.ts";
import { makeHandlers } from "./peerhandlers.ts";
import { request, sendFrame } from "./uplink.ts";
import { webrtcTransport } from "./peerrtc.ts";
import type { RtcIceServer } from "../shared/rtcrpc.ts";
import type { Logger } from "./log.ts";
import { Replica } from "./replica.ts";
import { state as accountState, revoke } from "./account.ts";

/** This daemon's one peer node: its identity, the keys it remembers, and the server as the relay it talks through. */
let log: Logger | null = null;
let id: Identity | null = null;
let n: PeerNode | null = null;
let pins: PinStore | null = null;

let mesh: Mesh | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
export function init(logger: Logger) {
  log = logger;
  if (!timer) refreshMesh();
  timer ??= setInterval(refreshMesh, 20_000);
  timer.unref?.();
}

export function refreshMesh() {
  const state = accountState();
  n?.checkAuthorization();
  if (!state || state.revoked?.revoked.includes(state.cred.pk)) { n?.overlay.close(); mesh = undefined; return; }
  mesh ??= new Mesh(node().opts.id, () => node().overlay.roster(() => request<Roster>("peer.roster", {}, 10_000)), node());
  void mesh.refresh(state.revoked?.revoked ?? []);
}
export const identity = () => (id ??= loadIdentity(configDir()));
export const pinStore = () => (pins ??= new PinStore(join(configDir(), "peers.json")));

const link: PeerLink = {
  lookup: (who) => request<PeerInfo>("peer.key", who),
  open: (to, body) => request("peer.open", { to, ...body }, 30_000),
  rpc: (to, env) => request("peer.rpc", { to, env }, 170_000),
  frame: (to, env) => sendFrame(to, env),
};

/** TURN credentials from the server, for when the two devices cannot reach each other directly (cached for a while). */
let iceCache: { at: number; list: RtcIceServer[] } | undefined;
async function ice(): Promise<RtcIceServer[]> {
  if (iceCache && Date.now() - iceCache.at < 10 * 60_000) return iceCache.list;
  try { const list = await request<RtcIceServer[]>("ice", {}, 10_000); iceCache = { at: Date.now(), list: Array.isArray(list) ? list : [] }; }
  catch { iceCache = { at: Date.now() - 9 * 60_000, list: [] }; }
  return iceCache.list;
}

let shared: Replica | undefined;
export function replica() {
  return shared ??= new Replica(join(configDir(), "mesh.sqlite"), accountState, r => {
    revoke(r);
    n?.checkAuthorization();
    void import("./rpc.ts").then(rpc => rpc.endSessionsSoon());
  });
}

export function node(): PeerNode {
  return (n ??= new PeerNode({ id: loadConfig().deviceId, identity: identity(), pins: pinStore(), link, handlers: makeHandlers(() => log ?? ({ info() {}, warn() {}, error() {} } as any)), logger: log ?? ({ info() {}, warn() {}, error() {} } as any), account: accountState, replica: replica(), transport: webrtcTransport(ice) }));
}
export function closeAll() {
  clearInterval(timer);
  timer = undefined;
  mesh = undefined;
  n?.closeAll();
}
/** For tests: stand in for the node. */
export function _setNode(x: PeerNode | null) { n = x; }
