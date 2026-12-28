import { Mesh, type Roster } from "./mesh.ts";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { loadIdentity, type Identity } from "./identity.ts";
import { configDir } from "./paths.ts";
import { PeerError, PeerNode, PinStore, type PeerInfo, type PeerLink } from "./peer.ts";
import * as deviceinfo from "./deviceinfo.ts";
import { makeHandlers } from "./peerhandlers.ts";
import { linked, request } from "./uplink.ts";
import * as relay from "./relay.ts";
import * as personas from "./persona.ts";
import { makeShelf } from "./shelf.ts";
import { arch, networkInterfaces, platform } from "node:os";
import { DAEMON_VERSION, PROTOCOL_VERSION } from "../shared/version.ts";
import { webrtcTransport } from "./peerrtc.ts";
import type { RtcIceServer } from "../shared/rtcrpc.ts";
import type { Logger } from "./log.ts";
import { Replica } from "./replica.ts";
import { inboxKey, state as accountState, revoke } from "./account.ts";

/** This daemon's one peer node: its identity, the keys it remembers, and the server as the relay it talks through. */
let log: Logger | null = null;
let id: Identity | null = null;
let n: PeerNode | null = null;
let pins: PinStore | null = null;

let mesh: Mesh | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
const TICK_MS = 5_000;
export function init(logger: Logger) {
  log = logger;
  if (timer) return;
  refreshMesh();
  let last = Date.now(), nets = addresses(), ticks = 0;
  timer = setInterval(() => {
    const now = Date.now(), slept = now - last > TICK_MS * 4, here = addresses(), moved = here !== nets;
    last = now; nets = here;
    if (slept || moved) { // channels may be dead without anything saying so: find out now, and connect again right away
      logger.info(slept ? "this device was asleep: checking its connections" : "the network changed: checking connections");
      n?.wake(); mesh?.reset(); refreshMesh();
    } else if (++ticks % 4 === 0) refreshMesh();
    if (ticks % 12 === 1) { publishInfo(); void publishChats(); }
  }, TICK_MS);
  timer.unref?.();
}
const addresses = () => { try { return JSON.stringify(Object.values(networkInterfaces()).flatMap((l) => (l ?? []).filter((a) => !a.internal && !(a.family === "IPv6" && a.address.startsWith("fe80"))).map((a) => a.family === "IPv6" ? a.address.split(":").slice(0, 4).join(":") : a.address)).sort()); } catch { return ""; } };

/** What this device says about itself to the others (daemon/deviceinfo.ts). */
function publishInfo() {
  try {
    if (accountState() && deviceinfo.publish(node().opts.id, identity(), { os: platform(), arch: arch(), version: DAEMON_VERSION, protocol: PROTOCOL_VERSION })) node().overlay.spread();
  } catch { /* tried again in a minute */ }
}
/** The owner's devices as they know each other, without the server: names and groups, what each runs on, when it was last seen, and which can be reached from here now. */
export function devices() {
  publishInfo();
  const me = node().opts.id, about = deviceinfo.list(members()), reach = new Set(node().overlay.reach());
  return replica().settings([]).map((d) => ({ ...d, ...about.get(d.id), online: d.id === me || reach.has(d.id), self: d.id === me }));
}

/** This device's list of chats, sealed for the owner's browsers, for when it is switched off (daemon/chatlists.ts). */
async function publishChats() {
  try {
    const pub = inboxKey();
    if (!pub || !accountState()) return;
    const [{ publish }, chat] = await Promise.all([import("./chatlists.ts"), import("./agentchat.ts")]);
    if (await publish(node().opts.id, identity(), pub, chat.list())) node().overlay.spread();
  } catch { /* tried again in a minute */ }
}

/** The server is back: channels that failed without it are worth trying at once. */
export function serverBack() { relayOn = undefined; mesh?.reset(); refreshMesh(); }
export function refreshMesh() {
  const state = accountState();
  n?.checkAuthorization();
  if (!state || state.revoked?.revoked.includes(state.cred.pk)) { n?.overlay.close(); mesh = undefined; return; }
  mesh ??= new Mesh(node().opts.id, () => node().overlay.roster(() => request<Roster>("peer.roster", {}, 10_000)), node(), (m) => log?.warn(m));
  void mesh.refresh(state.revoked?.revoked ?? []);
}
export const identity = () => (id ??= loadIdentity(configDir()));
export const pinStore = () => (pins ??= new PinStore(join(configDir(), "peers.json")));

const link: PeerLink = {
  lookup: (who) => request<PeerInfo>("peer.key", who),
  open: (to, body) => request("peer.open", { to, ...body }, 30_000),
  rpc: (to, env) => request("peer.rpc", { to, env }, 170_000),
  frame: () => { throw new PeerError("the channel closed"); }, // streams travel on the channel itself, never through the server
};

/** TURN credentials from the server, for when the two devices cannot reach each other directly (cached for a while). */
let iceCache: { at: number; list: RtcIceServer[] } | undefined;
async function ice(): Promise<RtcIceServer[]> {
  if (iceCache && Date.now() - iceCache.at < 10 * 60_000) return iceCache.list;
  try { const list = await request<RtcIceServer[]>("ice", {}, 10_000); iceCache = { at: Date.now(), list: Array.isArray(list) ? list : [] }; }
  catch { iceCache = { at: Date.now() - 9 * 60_000, list: [] }; }
  return iceCache.list;
}

/** Whether the owner lets the server carry a channel that cannot be made any other way (Account → Relay). */
let relayOn: { at: number; on: boolean } | undefined;
const serverRelay = {
  async on() {
    if (!linked()) return false;
    if (relayOn && Date.now() - relayOn.at < 60_000) return relayOn.on;
    const on = await request<{ on?: unknown }>("relay", {}, 8_000).then((r) => r?.on === true, () => false);
    relayOn = { at: Date.now(), on };
    return on;
  },
  open: relay.open,
};

/** Who belongs to the account, as of a moment ago: checking everyone's signatures each time something is passed on would be wasteful. */
let known: { at: number; list: import("../shared/account.ts").AccountCred[] } | undefined;
function members() {
  if (!known || Date.now() - known.at > 10_000) known = { at: Date.now(), list: replica().snapshot().members };
  return known.list;
}
let shared: Replica | undefined;
export function replica() {
  if (shared) return shared;
  shared = openReplica();
  shared.onChange = () => {
    known = undefined;
    n?.overlay.spread();
    void import("./rtcrpc.ts").then((r) => r.inboxChanged()); // another device's notice, or what was read there: the open tabs hear of it now
  };
  return shared;
}
function openReplica() {
  return new Replica(join(configDir(), "mesh.sqlite"), accountState, r => {
    revoke(r);
    n?.checkAuthorization();
    void import("./rpc.ts").then(rpc => rpc.endSessionsSoon());
  });
}

export function node(): PeerNode {
  if (n) return n;
  n = new PeerNode({ id: loadConfig().deviceId, identity: identity(), pins: pinStore(), link, handlers: makeHandlers(() => log ?? ({ info() {}, warn() {}, error() {} } as any)), logger: log ?? ({ info() {}, warn() {}, error() {} } as any), account: accountState, replica: replica(), transport: { ...webrtcTransport(ice), relay: serverRelay } });
  n.overlay.shelf = makeShelf(members);
  personas.onChange(() => n?.overlay.spread());
  const me = n;
  void import("./rtcrpc.ts").then((r) => { r.setReach(() => me.overlay.reach()); me.onChange(r.reachChanged); r.reachChanged(); });
  return n;
}
export function closeAll() {
  clearInterval(timer);
  timer = undefined;
  mesh = undefined;
  n?.closeAll();
}
/** For tests: stand in for the node. */
export function _setNode(x: PeerNode | null) { n = x; }
