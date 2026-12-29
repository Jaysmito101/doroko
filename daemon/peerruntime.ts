import { Mesh, type Roster } from "./mesh.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { meets, parseMeet, type MeetSettings } from "../shared/meet.ts";
import { writeAtomic } from "./atomicfile.ts";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { loadIdentity, type Identity } from "./identity.ts";
import { configDir } from "./paths.ts";
import { PeerError, PeerNode, PinStore, type PeerInfo, type PeerLink } from "./peer.ts";
import * as deviceinfo from "./deviceinfo.ts";
import { makeHandlers } from "./peerhandlers.ts";
import { linked, request } from "./uplink.ts";
import * as meeting from "./meeting.ts";
import * as catchup from "./catchup.ts";
import * as relay from "./relay.ts";
import * as personas from "./persona.ts";
import { makeShelf } from "./shelf.ts";
import { arch, networkInterfaces, platform } from "node:os";
import { DAEMON_VERSION, PROTOCOL_VERSION } from "../shared/version.ts";
import { webrtcTransport } from "./peerrtc.ts";
import type { RtcIceServer } from "../shared/rtcrpc.ts";
import type { Logger } from "./log.ts";
import { newest, Replica } from "./replica.ts";
import type { AccountCred } from "../shared/account.ts";
import { DEVICE_TTL_S, turnServers } from "./turn.ts";
import * as activity from "./activity.ts";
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
  upTo = deviceinfo.get(loadConfig().deviceId)?.at ?? 0;
  refreshMesh();
  let last = Date.now(), nets = addresses(), ticks = 0;
  timer = setInterval(() => {
    const now = Date.now(), before = last, slept = now - last > TICK_MS * 4, here = addresses(), moved = here !== nets;
    last = now; nets = here;
    if (slept && n?.overlay.reach().length) upTo = before; // still listed: nothing has noticed yet that those channels are gone
    if (slept || moved) { // channels may be dead without anything saying so: find out now, and connect again right away
      logger.info(slept ? "this device was asleep: checking its connections" : "the network changed: checking connections");
      n?.wake(); meeting.nudge(); mesh?.reset(); refreshMesh();
    } else if (++ticks % 4 === 0) refreshMesh();
    if (ticks % 12 === 1) { followMeeting(); publishInfo(); void publishChats(); if (linked()) void serverRelay.on(true); }
    renewMeeting();
    if (existsSync(leavingFile())) void leave().finally(() => rmSync(leavingFile(), { force: true }));
  }, TICK_MS);
  timer.unref?.();
  followMeeting(); // only a running daemon does: it goes by the timer
}
const addresses = () => { try { return JSON.stringify(Object.values(networkInterfaces()).flatMap((l) => (l ?? []).filter((a) => !a.internal && !(a.family === "IPv6" && a.address.startsWith("fe80"))).map((a) => a.family === "IPv6" ? a.address.split(":").slice(0, 4).join(":") : a.address)).sort()); } catch { return ""; } };

/** `doroko uninstall` runs beside the daemon: it leaves this file, and the daemon, which has the connections, tells the others and takes it away. */
export const leavingFile = () => join(configDir(), "leaving");
let leaving = false;
/** Tell the owner's other devices that Doroko is being removed from this one. Returns how many could be told now. */
export async function leave(): Promise<number> {
  if (!accountState() || leaving) return 0;
  leaving = true;
  deviceinfo.publish(node().opts.id, identity(), { os: platform(), arch: arch(), version: DAEMON_VERSION, protocol: PROTOCOL_VERSION }, Date.now(), true);
  node().overlay.spread();
  await new Promise((r) => setTimeout(r, 1200));
  return node().overlay.reach().length;
}
/** What this device says about itself to the others (daemon/deviceinfo.ts). */
function publishInfo() {
  try {
    if (!leaving && accountState() && deviceinfo.publish(node().opts.id, identity(), { os: platform(), arch: arch(), version: DAEMON_VERSION, protocol: PROTOCOL_VERSION })) node().overlay.spread();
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

/**
 * How to find the owner's other devices is one of the settings those keep, so a new device cannot hear it from them before it found one. The
 * browser that adds it says so (account.pin); that counts until the shared settings have it, and becomes them on the account's first device.
 */
const toldFile = () => join(configDir(), "meet.json");
function toldMeeting(): MeetSettings | null { try { return parseMeet(JSON.parse(readFileSync(toldFile(), "utf8"))); } catch { return null; } }
export function startMeeting(m: MeetSettings, alone: boolean) {
  if (alone) replica().meet({ first: m });
  if (!replica().meet()) writeAtomic(toldFile(), JSON.stringify(m));
  followMeeting();
}
/** Before the settings are changed here: what this device goes by is what they change. */
export function keepMeeting() { const m = toldMeeting(); if (m) replica().meet({ first: m }); rmSync(toldFile(), { force: true }); }
export function meetSettings(): MeetSettings | null {
  const m = replica().meet();
  if (!m) return toldMeeting();
  rmSync(toldFile(), { force: true });
  return m;
}
/** The relays this device can be found through, as the shared settings say now. */
export function followMeeting() {
  const s = accountState(), mine = s && !s.revoked?.revoked.includes(s.cred.pk); // one that was removed has nothing to do there any more
  try {
    if (!log || !timer) return;
    const now = mine ? meetSettings() : null, me = node();
    meeting.follow(now, me.opts.id, log);
    if (!s || !meets(now)) return;
    const others = newest(members()).filter((c) => c.pk !== s.cred.pk && !s.revoked?.revoked.includes(c.pk));
    catchup.uses(now.secret);
    for (const c of others) if (me.connected(c.dev!) && !me.roundabout(c.dev!)) catchup.metOn(c.dev!, now.relays);
    meeting.also(catchup.listenFor(identity(), others.map((c) => ({ pk: c.pk, seen: deviceinfo.get(c.dev!)?.at })), s.revoked?.revoked ?? []));
  } catch { /* the settings are busy: tried again at the next change, or in a minute */ }
}
/** For a browser that is connected: how it finds this device again if it misses a new secret. */
export function catchUpFor(browser: string): { catchup?: string } {
  const now = meetSettings();
  if (!meets(now)) return {};
  catchup.uses(now.secret); catchup.gave(browser);
  return { catchup: catchup.keyFor(identity(), browser) };
}
/** The same for another device: the two work it out by themselves. */
function behind(to: string) {
  const c = newest(members()).find((x) => x.dev === to);
  return c && { secret: catchup.between(identity(), c.pk), relays: catchup.relaysOf(to) };
}
function renewMeeting() {
  try {
    const seq = accountState()?.revoked?.seq ?? -1, ids = newest(members()).map((c) => c.dev!).sort();
    if (meeting.due(seq, Math.max(0, ids.indexOf(node().opts.id))) && replica().meet()) { replica().meet("renew"); log?.info("a browser or device was removed: made a new secret for finding each other through relays"); }
  } catch { /* not authorized (any more), or busy: tried again in a moment */ }
}
/** Whom to stay connected to while the server is away: the owner's devices that were up lately, or that this one has heard nothing of yet, looked for through the relays. */
const AWAY_MS = 3 * 86400_000;
/** When this device was last up before it was off or asleep. Who was there around then counts as well: after a long sleep nobody has been heard of lately. */
let upTo = 0;
function lately(): Roster {
  const seen = deviceinfo.list(members()), now = Date.now();
  return newest(members()).filter((c) => { const s = seen.get(c.dev!); return !s || (!s.gone && s.seen > Math.min(now, upTo || now) - AWAY_MS); }).map((c) => ({ id: c.dev!, idpk: c.pk, name: c.label }));
}

/** The server is back: channels that failed without it are worth trying at once. */
export function serverBack() { relayOn = undefined; void serverRelay.on(true); mesh?.reset(); refreshMesh(); }
export function refreshMesh() {
  const state = accountState();
  n?.checkAuthorization();
  if (!state || state.revoked?.revoked.includes(state.cred.pk)) { n?.overlay.close(); mesh = undefined; return; }
  mesh ??= new Mesh(node().opts.id, () => node().overlay.roster(() => request<Roster>("peer.roster", {}, 10_000).catch((e) => { if (meeting.usable()) return lately(); throw e; })), node(), (m) => log?.warn(m));
  void mesh.refresh(state.revoked?.revoked ?? []);
}
export const identity = () => (id ??= loadIdentity(configDir()));
export const pinStore = () => (pins ??= new PinStore(join(configDir(), "peers.json")));

const devicesOf = (list: AccountCred[]): PeerInfo[] => newest(list).map((c) => ({ id: c.dev!, name: c.label, idpk: c.pk }));
const link: PeerLink = {
  lookup: async (who) => { // the devices know each other; the server only knows who is connected to it
    const all = devicesOf(members()), found = all.filter((d) => who.id ? d.id === who.id : d.name.toLowerCase() === who.name?.toLowerCase());
    if (found.length > 1) throw new PeerError(`more than one device is named "${(who.name ?? "").slice(0, 60)}"`);
    return found[0] ?? request<PeerInfo>("peer.key", who);
  },
  open: (to, body) => meeting.toDevice(to, "peer.open", { from: node().opts.id, ...body }, () => request<Awaited<ReturnType<PeerLink["open"]>>>("peer.open", { to, ...body }, 30_000), 10_000, behind(to)).catch((e) => {
    if (e instanceof Error && e.message === "that device is offline") throw new Error(`${devicesOf(members()).find((d) => d.id === to)?.name ?? "that device"} is offline`);
    throw e;
  }),
  rpc: (to, env) => meeting.toDevice(to, "peer.rpc", { from: node().opts.id, env }, () => request<Awaited<ReturnType<PeerLink["rpc"]>>>("peer.rpc", { to, env }, 170_000), 25_000, behind(to)),
  through: meeting.through,
  frame: () => { throw new PeerError("the channel closed"); }, // streams travel on the channel itself, never through the server
};

/** The owner's own relays, for when the two devices cannot reach each other directly. */
const ice = async (): Promise<RtcIceServer[]> => { try { return await turnServers(replica().turn(), DEVICE_TTL_S); } catch { return []; } };

/** Whether the owner lets the server carry a channel that cannot be made any other way (Account → Relay). */
let relayOn: { at: number; on: boolean } | undefined;
const serverRelay = {
  /** The devices keep that choice; the server only remembers it while it runs, and hears of a new one first. So they tell each other. */
  async on(fresh = false) {
    if (!linked()) return false;
    if (!fresh && relayOn && Date.now() - relayOn.at < 60_000) return relayOn.on;
    const on = await (async () => {
      const mine = accountState() ? replica().serverRelay() : undefined;
      const r = await request<{ on?: unknown; choice?: unknown }>("relay", mine ? { mine } : {}, 8_000);
      if (accountState()) replica().serverRelay(r?.choice);
      return r?.on === true;
    })().catch(() => false);
    relayOn = { at: Date.now(), on };
    return on;
  },
  open: relay.open,
};

/** Who belongs to the account, as of a moment ago: checking everyone's signatures each time something is passed on would be wasteful. */
let known: { at: number; list: AccountCred[] } | undefined;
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
    followMeeting();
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
  n = new PeerNode({ id: loadConfig().deviceId, identity: identity(), pins: pinStore(), link, handlers: makeHandlers(() => log ?? ({ info() {}, warn() {}, error() {} } as any)), logger: log ?? ({ info() {}, warn() {}, error() {} } as any), account: accountState, replica: replica(), transport: { ...webrtcTransport(ice), relay: serverRelay }, activity });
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
  meeting.stop();
  n?.closeAll();
}
/** For tests: stand in for the node. */
export function _setNode(x: PeerNode | null) { n = x; }
