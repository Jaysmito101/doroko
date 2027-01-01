import { logPage, clearLogFiles } from "./log.ts";
import { configDir } from "./paths.ts";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as chat from "./agentchat.ts";
import * as personas from "./persona.ts";
import * as desks from "./desks.ts";
import * as rooms from "./rooms.ts";
import * as chatfiles from "./chatfiles.ts";
import * as continuous from "./continuous.ts";
import * as workspaceNotes from "./workspacenotes.ts";
import * as agentlock from "./agentlock.ts";
import { personsPoll } from "./polls.ts";
import type { PollChange } from "../shared/poll.ts";
import { channelFlow } from "./channelflow.ts";
import type { FlowInput } from "../shared/channelflow.ts";
import { RPC_DEFAULT_TIMEOUT_MS, RPC_TIMEOUT_MS, validateRpc, type RpcParams, type RpcResponse } from "../shared/rpc.ts";
import * as agentrun from "./agentrun.ts";
import { detectAgents } from "./agents.ts";
import { inUse as usageInUse, shownUsage } from "./agentusage.ts";
import { history as usageHistory } from "./usagelog.ts";
import { getAgentModels } from "./agentmodels.ts";
import * as fsx from "./fs.ts";
import * as search from "./search.ts";
import { forgetFileList } from "./filelist.ts";
import * as carry from "./carry.ts";
import * as git from "./git.ts";
import * as ops from "./gitops.ts";
import { localOrigin } from "./localsite.ts";
import { native, probe } from "./native.ts";
import { appUrl, loadConfig } from "./config.ts";
import { backupPolicy, agentPolicy, filesPolicy, ownerPolicy } from "./policy.ts";
import { EDITOR_METHODS } from "../shared/editor.ts";
import type { CommitAsk, CompleteAsk } from "../shared/assist.ts";
import * as assist from "./assist.ts";
import * as editor from "./editor.ts";
import { endBackup, plainName, readBackup, startBackup } from "./backup.ts";
import { uninstall } from "./service.ts";
import * as updaterequest from "./updaterequest.ts";
import { authorizeRelease, checkUpdate, remoteUpdatesAllowed, updateAndRestart, updateInProgress } from "./update.ts";
import type { Logger } from "./log.ts";
import * as ws from "./workspaces.ts";
import * as terminal from "./terminal.ts";
import { pushId } from "./push.ts";
import { pushAll } from "./uplink.ts";
import * as peerruntime from "./peerruntime.ts";
import { dashboardStatus, killEverything, killTunnel, revokePort } from "./tunnel.ts";
import { tunnelPolicy } from "./policy.ts";
import * as desktop from "./desktop.ts";
import * as e2e from "./e2e.ts";
import * as rtcrpc from "./rtcrpc.ts";
import * as account from "./account.ts";
import * as activity from "./activity.ts";
import { BROWSER_TTL_S, turnServers, turnViews } from "./turn.ts";
import { checkCloudflare } from "./cloudflareturn.ts";
import type { TurnRelay, TurnSettings } from "../shared/turn.ts";
import * as meeting from "./meeting.ts";
import { relayName, type MeetMode, type MeetSettings, type MeetView } from "../shared/meet.ts";
import * as p2p from "./p2p.ts";
import { open as openRelay } from "./relay.ts";
import { others as listsOfOthers } from "./chatlists.ts";
import { type PqEnvelope, type PqOffer } from "../shared/pqc.ts";
import * as tools from "./bridge/toolstore.ts";

let active = 0, introducing = 0;
const MAX_ACTIVE = 4;
/**
 * Requests that mostly wait have their own limits, so they never use up the slots everything else needs: asking the agents' CLIs (seconds
 * each, much longer on a slow machine; daemon/agentusage.ts runs only two at once) and following a background process's output.
 */
const waiting = { cli: 0, follow: 0, write: 0 };
const WAIT_MAX = { cli: 16, follow: 32, write: 8 };
const waitLane = (method: string, p: Record<string, unknown>): keyof typeof waiting | null => method.startsWith("assist.") ? "write" : // they wait for a model
  method === "agents.usage" || method === "agent.models" || method === "agents.detect" ? "cli" : method === "chat.process.logs" && p.wait !== undefined ? "follow" : null;
/** Everything that changes state on the device. In read-only mode (doroko readonly on) none of these run. */
const CHANGES_THINGS = new Set([
  "local.action", "ws.add", "ws.remove", "ws.clone", "git.stage", "git.unstage", "git.discard", "git.commit", "git.checkout", "git.branch.create",
  "git.branch.delete", "git.merge", "git.stash", "git.fetch", "git.pull", "git.push", "git.remote.add", "git.remote.set-url", "git.remote.remove",
  "git.submodule.init", "git.submodule.update", "git.submodule.sync", "git.submodule.add", "git.submodule.remove", "agent.run", "chat.send", "chat.move", "persona.settings", "persona.put", "persona.delete", "chat.agentReads", "chat.react", "channel.create", "channel.set", "channel.card", "channel.poll", "desk.start", "desk.end", "desk.set", "desk.stop", "desk.compact", "desk.restart", "desk.drop", "desk.cancel", "desk.cancelPlan", "desk.room.put", "desk.room.delete", "desk.room.leave", "chat.agentsOut", "chat.stopTurn", "persona.vote", "persona.scout", "persona.develop", "chat.mentor", "chat.mentorProfile", "chat.autoContinue", "chat.queue.send", "chat.queue.edit", "chat.undo", "chat.branch", "schedule.save", "schedule.delete", "schedule.job", "schedule.enqueue", "chat.compact", "chat.upload", "chat.file", "daemon.uninstall",
  "git.undo", "git.revert", "git.cherrypick", "git.op.abort", "git.op.continue", "git.tag.create", "git.tag.delete", "git.resolve", "git.carry.push", "git.carry.drop", "git.carry.apply",
  "continuous.start", "continuous.upload", "continuous.pause", "continuous.resume", "continuous.stop", "continuous.rework", "continuous.review.comment", "continuous.review.attach", "continuous.edit.upload", "continuous.patch.edit", "continuous.approve", "continuous.publish", "continuous.reject", "continuous.delete", "continuous.proposal.delete", "workspace.notes.save", "workspace.notes.delete", "workspace.worktree.delete", "workspace.git.maintain",
  "tools.save", "tools.delete", "tools.run", "chat.widget", "chat.secret", "chat.checkpoint.restore", "chat.import.chunk", "chat.import", "chat.native.import", "chat.handedover",
  "fs.write.upload", "fs.write", "fs.mkdir", "fs.rename", "fs.delete",
]);
/** Direct workspace file edits/creations/deletions require `doroko files write on` (and readOnly off). */
const FILES_WRITE = new Set(["fs.write.upload", "fs.write", "fs.mkdir", "fs.rename", "fs.delete"]);
/** Operations that talk to a remote. Blocked by `doroko network off`. */
const NETWORK = new Set(["git.carry.push", "git.carry.drop", "git.fetch", "git.pull", "git.push", "git.submodule.init", "git.submodule.update", "git.submodule.add", "continuous.publish", "ws.clone"]);
const READONLY = new Set(["assist.agents", "assist.models", "assist.complete", "assist.commit", "assist.cancel", "editor.list", "backup.read", "backup.end", "usage.history", "channel.history", "git.pr.ready", "git.carry.look", "git.carry.find", "daemon.updateRequest", "chat.lists", "persona.list", "desk.list", "desk.room", "desk.room.read", "desk.carry", "local.probe", "net.speed", "inbox.list", "inbox.update", "alerts.get", "alerts.set", "turn.get", "turn.set", "meet.get", "meet.set", "activity.list", "chat.seen", "logs.read", "vault.read", "mesh.list", "network.status", "schedule.list", "account.status", "account.record", "tunnel.status", "agents.detect", "agents.usage", "terminal.shells", "desktop.monitors", "agent.models", "agent.status", "chat.threads", "chat.learner", "chat.journal", "chat.thread", "chat.image", "chat.media", "chat.rename", "chat.resolve", "chat.tree", "chat.unshare", "chat.pins", "chat.stop", "chat.queue.remove", "chat.queue.move", "chat.delete", "chat.process.logs", "chat.wait.cancel", "workspace.notes.list", "workspace.storage", "continuous.list", "continuous.patch", "continuous.patch.file", "continuous.attachment", "ws.list", "ws.browse", "git.status", "git.log", "git.branches", "git.remotes", "git.submodule.list", "git.diff", "git.grep", "git.show", "git.blob", "git.tag.list", "git.conflicts", "fs.tree", "fs.clipboard", "fs.read", "fs.raw", "fs.find", "fs.grep", "fs.caps", "remote.fs", "remote.p2p", "e2e.open", "e2e.rpc", "agent.poll", "agent.list", "agent.run", "tools.list", "chat.transcript", "chat.export", "chat.native.list"]); // agent.run logs itself (without the prompt)
const PRIVATE_CONTENT = new Set(["assist.complete", "assist.commit", "backup.start", "usage.history", "channel.flow", "channel.history", "channel.create", "channel.set", "channel.card", "channel.poll", "alerts.set", "turn.set", "meet.set", "desk.room", "desk.room.read", "desk.room.put", "desk.room.delete", "persona.put", "persona.scout", "desk.list", "desk.start", "desk.carry", "chat.mentorProfile", "chat.learner", "chat.journal", "local.action", "chat.tree", "chat.secret", "vault.write", "schedule.save", "schedule.enqueue", "peer.open", "peer.rpc", "notes.query", "tools.save", "tools.run", "chat.answer", "chat.queue.edit", "chat.widget", "chat.import.chunk", "chat.import", "agent.run", "chat.send", "chat.move", "chat.upload", "chat.file", "continuous.upload", "continuous.rework", "continuous.review.comment", "continuous.review.attach", "continuous.edit.upload", "fs.write.upload", "fs.write", "workspace.notes.save", "git.remote.add", "git.remote.set-url", "git.submodule.init", "git.submodule.update", "git.submodule.sync", "git.submodule.add", "git.submodule.remove"]);

/**
 * Where a request came from: the server itself ("server"), the server relaying a dashboard tab's encrypted session ("e2e": only the setup
 * of the tab's direct channel), or that direct channel ("rtc": everything a dashboard does). See shared/rtcrpc.ts.
 */
export type Via = "server" | "e2e" | "rtc" | /** An approved editor on this computer (daemon/editor.ts). */ "editor";
/** Methods only a direct dashboard channel may call through another transport than itself. */
const E2E_ONLY = new Set(["rtc.open"]);
/** Only a dashboard's direct channel (an account's trusted browser, once a root is pinned) may change which account owns this device. */
const RTC_ONLY = new Set(["editor.list", "editor.set", "backup.start", "backup.read", "backup.end", "daemon.updateRequest", "chat.lists", "mesh.signal", "net.speed", "inbox.list", "inbox.update", "alerts.get", "alerts.set", "turn.get", "turn.set", "meet.get", "meet.set", "activity.list", "chat.seen", "logs.read", "logs.clear", "vault.read", "vault.write", "account.pin", "account.record", "account.revoke", "account.status", "desktop.start", "desktop.stop"]);
/**
 * What the server may ask on its own: setting up a dashboard's encrypted session, and relaying the encrypted channels between the owner's
 * devices. It starts no updates (an approval comes from a trusted browser itself, daemon/update.ts), runs no agents, reads no files, notes or conversations: everything else needs one of the
 * account's trusted browsers (or, between devices, the encrypted device-to-device channel).
 */
const SERVER_ALLOWED = new Set(["e2e.open", "e2e.rpc", "peer.open", "peer.rpc"]);
/** A device not yet authorized for an account key does nothing but get authorized: the dashboard's setup and the account methods. */
const UNPINNED_SERVER = new Set(["e2e.open", "e2e.rpc"]);
const UNPINNED_RTC = new Set(["account.status", "account.pin"]);

/** After the account key changes, sessions opened under the old rules end (the browsers that may still connect reconnect at once). */
export function endSessionsSoon() { setTimeout(() => { e2e.closeAll(); rtcrpc.closeAll(); terminal.closeAll(); }, 1500); }

/**
 * The setup of a channel can arrive more than once: by several relays, by a relay and the server, or sent again because the answer got
 * lost. It is acted on once, and every copy gets that one answer (sealed for whoever asked, so of no use to anybody else).
 */
const answers = new Map<string, { at: number; answer: Promise<RpcResponse> }>();
const ANSWER_MS = 60_000, MAX_ANSWERS = 200;
export function handleRpc(logger: Logger, method: string, raw: unknown, via: Via = "server", pairingOnly = false, by?: string): Promise<RpcResponse> {
  if (via !== "server" || !SERVER_ALLOWED.has(method)) return handle(logger, method, raw, via, pairingOnly, by);
  const now = Date.now(), key = createHash("sha256").update(JSON.stringify([method, validateRpc(method, raw)])).digest("base64");
  const had = answers.get(key);
  if (had && now - had.at < ANSWER_MS) return had.answer;
  for (const [k, a] of answers) if (now - a.at >= ANSWER_MS || answers.size >= MAX_ANSWERS) answers.delete(k); else break;
  const answer = handle(logger, method, raw, via, pairingOnly);
  answers.set(key, { at: now, answer });
  const forget = () => { if (answers.get(key)?.answer === answer) answers.delete(key); };
  void answer.then((r) => { if (!r.ok) forget(); }, forget);
  return answer;
}
/** Entry point for every request. Re-validates everything: the server is not trusted. `by`: the trusted browser whose session it came in, if that is known. */
async function handle(logger: Logger, method: string, raw: unknown, via: Via, pairingOnly: boolean, by?: string): Promise<RpcResponse> {
  if (via === "e2e" && !E2E_ONLY.has(method)) return { ok: false, error: "use the direct connection" }; // the server negotiates; it does not carry requests
  if (via !== "e2e" && E2E_ONLY.has(method)) return { ok: false, error: "invalid request" };
  if (via === "rtc" && (method.startsWith("peer.") || method.startsWith("e2e.") || method.startsWith("rtc."))) return { ok: false, error: "not available from the dashboard" };
  if (via === "editor" && (!EDITOR_METHODS.has(method) || !account.pinned())) return { ok: false, error: account.pinned() ? "not available in the editor" : account.NOT_AUTHORIZED };
  if (via !== "editor" && method.startsWith("assist.")) return { ok: false, error: "only available in a code editor" };
  if (via !== "rtc" && via !== "editor" && RTC_ONLY.has(method)) return { ok: false, error: "invalid request" };
  const pinned = account.pinned();
  if ((!pinned && via === "server" && !UNPINNED_SERVER.has(method)) ||
      ((!pinned || pairingOnly) && via === "rtc" && !UNPINNED_RTC.has(method))) return { ok: false, error: account.NOT_AUTHORIZED };
  if (via === "server" && !SERVER_ALLOWED.has(method) && pinned) { logger.warn(`rpc refused (server, account key): ${method.slice(0, 40)}`); return { ok: false, error: "this device only takes that from its account's trusted browsers" }; }
  const p = validateRpc(method, raw);
  if (!p) { logger.warn(`rpc rejected (invalid): ${method.slice(0, 40)}`); return { ok: false, error: "invalid request" }; }
  if (method === "rtc.open") {
    try { return { ok: true, result: await rtcrpc.open(logger, p as any, async (m, params) => {
      const r = await handleRpc(logger, m, params, "rtc", pairingOnly);
      return m === "meet.get" && r.ok && by ? { ...r, result: { ...r.result as MeetView, ...peerruntime.catchUpFor(by) } } : r;
    }, pairingOnly, (ch) => openRelay(ch, "")) }; }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  }
  if (method === "e2e.open") {
    try { return { ok: true, result: await e2e.openSession(p as PqOffer, (p as { client?: unknown }).client, (p as { revoked?: unknown }).revoked, (p as { inbox?: unknown }).inbox, (p as { pqRoot?: unknown }).pqRoot) }; }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  }
  if (method === "e2e.rpc") {
    try {
      const result = await e2e.runEncryptedRpc(p as PqEnvelope, (innerM, innerRaw, onlyPair, browser) => handleRpc(logger, innerM, innerRaw, "e2e", onlyPair, browser));
      return { ok: true, result };
    }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  }
  if (method === "mesh.signal") { // passes sealed setup along and waits: it takes none of this device's request slots
    if (introducing >= 16) return { ok: false, error: "device busy" };
    introducing++;
    try {
      const { to, ...op } = p as { to: string; method: "e2e.open" | "e2e.rpc"; params: Record<string, unknown> };
      const ch = await peerruntime.node().connect({ id: to });
      return { ok: true, result: await ch.call({ op: "dash", ...op }) };
    } catch (e) { return { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 400) }; }
    finally { introducing--; }
  }
  const own = ownerPolicy();
  if (own.readOnly && CHANGES_THINGS.has(method) && !(method === "chat.autoContinue" && p.enabled === false) && !(method === "git.stash" && (p.action === "count" || p.action === "list")))
    return { ok: false, error: "this device is read-only for the dashboard (the owner can change that on the device: doroko readonly off)" };
  if (FILES_WRITE.has(method) && !filesPolicy().write)
    return { ok: false, error: "file editing is off on this device (enable it there with: doroko files write on)" };
  if (!own.gitNetwork && NETWORK.has(method))
    return { ok: false, error: "network git operations are switched off on this device (the owner can change that there: doroko network on)" };
  usageInUse();
  const lane = waitLane(method, p);
  if (lane ? waiting[lane] >= WAIT_MAX[lane] : active >= MAX_ACTIVE) return { ok: false, error: "device busy" };
  if (lane) waiting[lane]++; else active++;
  // Audit trail (shipped to the server's log store too). Mutations are logged at info; reads are quiet.
  if (!READONLY.has(method)) {
    logger.info(PRIVATE_CONTENT.has(method) ? `rpc ${method} [content redacted]` : `rpc ${method} ${JSON.stringify(p).slice(0, 200)}`);
  }
  let slotTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A request that outlives the time its caller waits for it gives its slot back (its work may still finish): one stuck call must not
    // leave the device answering "device busy" to everything.
    const limit = (RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS) + 10_000;
    if (CHANGES_THINGS.has(method)) { git.forgetStatus(); forgetFileList(); } // a status or search asked from now on sees this change
    const result = await Promise.race([dispatch(logger, method, p), new Promise<never>((_, reject) => { slotTimer = setTimeout(() => reject(new Error(`${method} took too long on this device`)), limit); })]);
    if (CHANGES_THINGS.has(method)) { git.forgetStatus(); forgetFileList(); } // and so does one asked while it ran
    return { ok: true, result };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!READONLY.has(method)) logger.warn(PRIVATE_CONTENT.has(method) ? `rpc ${method} failed [content redacted]` : `rpc ${method} failed: ${msg.slice(0, 200)}`);
    return { ok: false, error: msg.slice(0, 400) };
  } finally { clearTimeout(slotTimer); if (lane) waiting[lane]--; else active--; }
}

async function dispatch(logger: Logger, m: string, p: RpcParams): Promise<unknown> {
  const root = () => ws.get(p.ws as string).path;
  switch (m) {
    case "agents.detect": return detectAgents();
    case "net.speed": return p.dir === "down" ? { data: "0".repeat(p.bytes as number) } : { received: (p.data as string).length }; // measured by the tab, which times it
    case "agents.usage": return shownUsage(p.agent as string | undefined, p.refresh === true);
    case "usage.history": return usageHistory(p.tz as number);
    case "backup.start": {
      if (!backupPolicy().remote) throw new Error("backups from the dashboard are off on this device (the owner can change that there: doroko policy set backup.remote on)");
      const id = loadConfig().deviceId, started = startBackup(p as { key: string; salt: string; part: string }, { id, name: peerruntime.devices().find((d) => d.self)?.name ?? plainName() });
      activity.note("backup_made", "For a browser, without the device's keys");
      return started;
    }
    case "editor.list": return editor.view();
    case "assist.agents": return assist.agents();
    case "assist.models": return assist.models(String(p.agent));
    case "assist.complete": return assist.complete(p as CompleteAsk);
    case "assist.commit": return assist.commit(p as CommitAsk);
    case "assist.cancel": return assist.cancel(String(p.id));
    case "editor.set": if (p.trust) editor.approve(String(p.pk), "in a browser"); else editor.remove(String(p.pk)); return editor.view();
    case "backup.read": return readBackup(String(p.id), Number(p.offset));
    case "backup.end": return endBackup(String(p.id));
    case "terminal.shells": return terminal.listShells();
    case "logs.read": return logPage(configDir(), p);
    case "logs.clear": return clearLogFiles(configDir(), Number(p.days));
    case "inbox.list": return peerruntime.replica().inbox();
    case "inbox.update": {
      peerruntime.replica().inbox(p.ids as number[], p.clear as boolean);
      rtcrpc.inboxChanged();
      return true;
    }
    case "chat.seen": {
      const { changed, ...seen } = peerruntime.replica().seen(p as import("./replica.ts").Seen);
      if (changed) rtcrpc.inboxChanged(); // the other browsers ask again
      return seen;
    }
    case "alerts.get": case "alerts.set": {
      const x = p as { push?: import("../shared/alerts.ts").PushTarget; test?: string }, r = peerruntime.replica();
      const { targets, ...view } = r.alerts(m === "alerts.get" || x.test ? undefined : x.push ? { push: { id: pushId(x.push.endpoint), to: x.push } } : p);
      if (!x.test) return view; // the keys stay on the devices
      const one = targets.get(x.test);
      if (!one || !await pushAll(new Map([[x.test, one]]), { title: "Doroko can reach you", body: "Alerts arrive like this, also while Doroko is closed.", tag: "doroko-test", hash: "#/" })) throw new Error("the browser's push service did not take the test alert");
      return view;
    }
    case "turn.get": case "turn.set": {
      if (p.add && (p.add as TurnRelay).kind === "cloudflare") await checkCloudflare(p.add as TurnRelay); // a mistyped key says so now, not when a connection fails
      const relays = peerruntime.replica().turn(m === "turn.get" ? undefined : p as { add: TurnRelay } | { remove: string });
      if (m === "turn.set") activity.note(p.add ? "turn_added" : "turn_removed", p.add ? (p.add as TurnRelay).urls[0] : "");
      return { relays: turnViews(relays), ice: await turnServers(relays, BROWSER_TTL_S) } satisfies TurnSettings; // a shared secret or API token stays on the devices
    }
    case "meet.get": return meeting.view();
    case "meet.set": {
      if (p.mode === "off" && !loadConfig().server) throw new Error("This device uses no Doroko server, so without relays nothing could find it. On the device, connect it to one first: doroko server https://…");
      peerruntime.keepMeeting();
      const { mode, relays } = peerruntime.replica().meet(p as { mode?: MeetMode; relays?: string[] })!;
      activity.note("meet_changed", mode === "off" ? "server only" : `${mode} first: ${relays.map(relayName).join(", ")}`);
      peerruntime.followMeeting(); // before the answer, which says how the relays are doing
      return meeting.view();
    }
    case "activity.list": return activity.recent(p.limit as number);
    case "vault.read": return peerruntime.replica().vault();
    case "vault.write": return peerruntime.replica().vault(String(p.slot), String(p.value));
    case "mesh.list":
    case "mesh.set":
      if (m === "mesh.set") peerruntime.replica().settings([String(p.field), String(p.id), String(p.value)]);
      return peerruntime.devices()
        .map(({ name: _n, self: _s, ...d }) => d);
    case "chat.lists": return listsOfOthers(peerruntime.node().opts.id, peerruntime.replica().snapshot().members);
    case "network.status": return peerruntime.node().network();
    case "tunnel.status": return dashboardStatus(tunnelPolicy().ports);
    case "tunnel.kill": return killTunnel(p.local as number);
    case "tunnel.unexpose": return { exposed: revokePort(p.port as number) };
    case "tunnel.killAll": return killEverything();
    case "peer.open": return peerruntime.node().handleOpen(p as any);
    case "peer.rpc": return peerruntime.node().handleRpc(p as any);
    case "desktop.monitors": return desktop.listMonitors();
    case "agent.models": return getAgentModels(p.agent as string);
    case "local.probe": return probe(appUrl(loadConfig()), localOrigin);
    case "local.action": return native(root(), String(p.id), String(p.proof), String(p.action), String(p.path), Number(p.line));
    case "ws.list": return ws.list();
    case "ws.browse": return ws.browse(p.path as string, p.hidden === true);
    case "ws.add": return ws.add(p.path as string);
    case "ws.remove": ws.remove(p.ws as string); return {};
    case "ws.clone": return ws.clone(p.url as string, (x) => logger.info(x));
    case "git.status": return git.status(root());
    case "git.log": return git.log(root(), p as any);
    case "git.branches": return git.branches(root());
    case "git.remotes": return git.remotes(root());
    case "git.remote.add": return git.remoteAdd(root(), p.name as string, p.url as string);
    case "git.remote.set-url": return git.remoteSetUrl(root(), p.name as string, p.url as string);
    case "git.remote.remove": return git.remoteRemove(root(), p.name as string);
    case "git.submodule.list": return git.submoduleList(root());
    case "git.submodule.init": return git.submoduleInit(root(), p.path as string | undefined);
    case "git.submodule.update": return git.submoduleUpdate(root(), p.mode as "recorded" | "latest", p.path as string | undefined);
    case "git.submodule.sync": return git.submoduleSync(root(), p.path as string | undefined);
    case "git.submodule.add": return git.submoduleAdd(root(), p.url as string, p.path as string, p.branch as string | undefined);
    case "git.submodule.remove": return git.submoduleRemove(root(), p.path as string);
    case "git.diff": return git.diff(root(), p as any);
    case "git.stash": return ops.stash(root(), p as any);
    case "git.undo": return ops.undoCommit(root());
    case "git.revert": return ops.revert(root(), p.commit as string);
    case "git.cherrypick": return ops.cherryPick(root(), p.commit as string);
    case "git.show": return ops.show(root(), p.commit as string);
    case "git.blob": return git.blobImage(root(), p.path as string, p.rev as string);
    case "git.op.abort": return ops.opAbort(root());
    case "git.op.continue": return ops.opContinue(root(), p.message as string | undefined);
    case "git.tag.list": return ops.tagList(root());
    case "git.tag.create": return ops.tagCreate(root(), p.name as string, p.commit as string | undefined, p.message as string | undefined);
    case "git.tag.delete": return ops.tagDelete(root(), p.name as string);
    case "git.conflicts": return ops.conflicts(root(), p.path as string);
    case "git.resolve": return ops.resolve(root(), p.path as string, p as any);
    case "git.pr.ready": return (await import("./cardpr.ts")).ready(ws.get(p.ws as string));
    case "git.carry.look": return carry.look(ws.get(p.ws as string), p.commits ? p as { branch: string; commits: string[] } : undefined);
    case "git.carry.find": return carry.find(p as { keys: string[]; commit?: string });
    case "git.carry.pack": return carry.pack(root(), p.base as string);
    case "git.carry.push": return carry.push(root(), p.remote as string);
    case "git.carry.drop": return carry.drop(root(), p.temp as string);
    case "git.carry.apply": {
      const { upload, ...rest } = p as { upload?: string } & Record<string, unknown>;
      return carry.apply(ws.get(p.ws as string), (upload ? { ...rest, patch: carry.unpack(chat.takeUpload(upload)) } : rest) as unknown as carry.Incoming);
    }
    case "git.grep": return git.grep(root(), p.q as string);
    case "git.stage": return git.stage(root(), p.paths as string[]);
    case "git.unstage": return git.unstage(root(), p.paths as string[]);
    case "git.discard": return git.discard(root(), p.paths as string[]);
    case "git.commit": return git.commit(root(), p.message as string, p.amend === true);
    case "git.checkout": return git.checkout(root(), p.branch as string, p.detach === true);
    case "git.branch.delete": return git.deleteBranch(root(), p.name as string);
    case "git.merge": return ops.merge(root(), p.name as string, p.mode as "ff-only" | "merge");
    case "git.branch.create": return git.createBranch(root(), p.name as string, p.from as string | undefined);
    case "git.fetch": return git.fetch(root(), p.remote as string | undefined);
    case "git.pull": return ops.pull(root(), p.mode as "ff-only" | "merge");
    case "git.push": return git.push(root(), p.remote as string | undefined);
    case "daemon.updateRequest": { const r = updaterequest.waiting(); return r ? { id: r.id, version: r.signed.manifest.version } : {}; }
    case "daemon.update": {
      if (p.cliRequest) { updaterequest.approve(p.cliRequest as string, p.approval); return { updating: false, cli: true }; } // the command waiting in a terminal there installs it, not this
      if (!remoteUpdatesAllowed()) throw new Error("remote updates are disabled on this device (re-enable there with: doroko updates --remote on)");
      if (updateInProgress()) return { updating: true, inProgress: true };
      const cfg = loadConfig();
      const chk = await checkUpdate(cfg);
      if (chk.state !== "outdated" && p.force !== true) return { updating: false, current: chk.current, latest: chk.latest, reason: chk.state === "ahead" ? "this daemon is newer than the server" : "already up to date" };
      if (!chk.available && p.force !== true) throw new Error("the server has no build for this platform");
      const by = { approval: p.approval };
      authorizeRelease(chk.release, by); // refuse here, with the reason; applyUpdate checks again what it really installs
      setTimeout(() => void updateAndRestart(logger, cfg, "approved in the dashboard", by, p.force === true), 500);
      return { updating: true, from: chk.current, to: chk.latest };
    }
    case "daemon.uninstall": {
      // Reply first, then remove ourselves (service, PATH entry, files) and exit with code 0 so nothing restarts us.
      setTimeout(async () => {
        try { for (const s of await uninstall({ fromDaemon: true })) logger.info("uninstall: " + s); } catch (e) { logger.error("uninstall failed: " + e); }
        setTimeout(() => process.exit(0), 500);
      }, 800);
      return { ok: true };
    }
    case "agent.run": return agentrun.start(logger, p.ws as string, p.agent as string, p.prompt as string, { model: p.model as string | undefined, effort: p.effort as string | undefined });
    case "agent.poll": return agentrun.poll(p.run as string, p.from as number);
    case "agent.stop": return agentrun.stop(logger, p.run as string);
    case "account.status": return typeof p.challenge === "string" ? { proof: account.pairProof(p.challenge) } : account.status();
    case "desktop.start": activity.note("session_opened", "Remote desktop", { who: "desktop", quietMs: 3600_000 }); return desktop.start(logger, p.session as string, p.monitor as string, p.sdp as string);
    case "desktop.stop": return desktop.stopSession(p.session as string);
    case "schedule.list": return (await import("./schedule.ts")).list();
    case "schedule.save": return (await import("./schedule.ts")).saveEvent(p as any);
    case "schedule.delete": return (await import("./schedule.ts")).deleteEvent(p.id as string);
    case "schedule.job": return (await import("./schedule.ts")).jobAction(p.id as string, p.action as "cancel" | "retry" | "top");
    case "schedule.enqueue": return (await import("./schedule.ts")).enqueue(p as any);
    case "account.pin": { const r = account.pin(p.cred, p.revoked, p.inbox, p.pqRoot); if (p.meet) peerruntime.startMeeting(p.meet as MeetSettings, p.alone === true); logger.info(`account key pinned: ${r.fingerprint}`); endSessionsSoon(); return r; }
    case "account.record": return account.record(p as unknown as Parameters<typeof account.record>[0]);
    case "account.revoke": { const r = account.revoke(p.revoked); endSessionsSoon(); return r; }
    case "agent.list": return agentrun.list();
    case "agent.status": return agentlock.active(typeof p.ws === "string" ? p.ws : undefined);
    case "chat.send": return p.participate ? chat.converse(logger, p as any) : (!p.tag && chat.dismiss(logger, p as any)) || (p.tag ? chat.tagged(logger, p as any) : p.steer ? chat.steer(logger, p as any) : p.queue ? chat.enqueue(logger, p as any) : chat.send(logger, p as any));
    case "chat.queue.send": return chat.sendQueued(logger, p.thread as string, p.id as string);
    case "chat.queue.remove": return chat.removeQueued(p.thread as string, p.id as string);
    case "chat.pins": return chat.setPins(p.thread as string, p.pins as string[]);
    case "chat.branch": return chat.branch(logger, p.thread as string, p.turn as string, undefined, p.on === "ask" ? "ask" : undefined);
    case "chat.undo": return chat.undoTurn(logger, p.thread as string, p.turn as string);
    case "chat.queue.edit": return chat.editQueued(p.thread as string, p.id as string, p.prompt as string);
    case "chat.queue.move": return chat.moveQueued(p.thread as string, p.id as string, p.to as number);
    case "chat.file": return chatfiles.receive(p.upload as string, p.name as string, p.seq as number, p.total as number, p.data as string);
    case "chat.upload": return chat.upload(p.upload as string, p.seq as number, p.total as number, p.data as string);
    case "chat.threads": return typeof p.worker === "string" ? chat.workers(p.worker) : chat.list(p.ws as string | undefined);
    case "chat.learner": return chat.learnerRecords();
    case "chat.journal": return chat.journal(p);
    case "persona.list": { const v = personas.view(); return p.rev && p.rev === v.rev ? { same: true } : v; }
    case "persona.settings": return personas.setSettings(p.settings);
    case "persona.put": { const kept = personas.put(p.persona as any); desks.syncOwnNotes(logger, kept.id); desks.claimHomes(); return personas.get(kept.id) ?? kept; } // a note the person corrected goes into the agent's file
    case "persona.delete": if (desks.deskOf(p.id as string)) desks.end(logger, p.id as string); personas.remove(p.id as string); rooms.roomGone(p.id as string); return { ok: true };
    case "desk.list": return desks.view();
    case "desk.start": return desks.start(logger, p as any);
    case "desk.end": return desks.end(logger, p.persona as string);
    case "desk.set": return desks.change(p.persona as string, p as any);
    case "desk.stop": return desks.stop(logger, p.persona as string);
    case "desk.compact": return desks.compact(logger, p.persona as string);
    case "desk.restart": return desks.restart(p.persona as string);
    case "desk.carry": return desks.carry(p.persona as string);
    case "desk.drop": return desks.drop(p.persona as string, p.id as string);
    case "desk.cancelPlan": return desks.cancelPlan(p.persona as string, p.id as string);
    case "desk.room": return rooms.hasRoom(p.persona as string) ? rooms.roomFiles(rooms.roomOf(p.persona as string)) : { files: [], bytes: 0, more: false };
    case "desk.room.read": return rooms.roomChunk(p.persona as string, p.path as string, p.offset as number);
    case "desk.room.put": {
      const put = () => rooms.roomPut(p.persona as string, p.path as string, p.offset as number, p.data as string, p.last as boolean, p.was as number | undefined);
      return p.was === undefined ? put() : desks.personSaves(logger, p.persona as string, p.path as string, put); // else: a room that moves here
    }
    case "desk.room.delete": return rooms.roomRemove(p.persona as string, p.path as string);
    case "desk.room.leave": return rooms.roomLeave(p.persona as string);
    case "desk.cancel": return desks.cancelErrand(p.persona as string, p.id as string);
    case "chat.stopTurn": return desks.stopTurn(logger, p.thread as string, p.turn as string);
    case "channel.create": return chat.createChannel(logger, p as any);
    case "channel.set": return chat.setChannel(logger, p as any);
    case "channel.card": return chat.personsCard(logger, p as any);
    case "channel.poll": { const { thread, ...change } = p; return personsPoll(logger, thread as string, change as PollChange); }
    case "channel.flow": {
      const input = p.input as FlowInput;
      if (ownerPolicy().readOnly && !["skill", "look", "detail", "status", "diff"].includes(input.action)) throw new Error("This device is read-only");
      chat.kit.load();
      const t = chat.kit.threads.get(p.thread as string);
      if (!t) throw new Error("Channel not found");
      return channelFlow(logger, t, input, { id: "you", name: "You" });
    }
    case "channel.history": return chat.cardHistory(p.thread as string, p.id as string);
    case "chat.agentsOut": return chat.setAgentsOut(p.thread as string, p.out as boolean);
    case "chat.agentReads": return chat.setReads(p.thread as string, p.persona as string, p.on as boolean);
    case "chat.react": return chat.react(p.thread as string, p.turn as string, p.mark as import("../shared/follow.ts").Emote, p.on as "ask" | undefined, p.set as boolean);
    case "persona.vote": return chat.voteVoice(logger, p.thread as string, p.turn as string | undefined, p.vote as 1 | 0 | -1, p.how as "tone" | "switch" | undefined);
    // these take a minute: they are started here, and persona.list says when they are done
    case "persona.scout": case "persona.develop":
      if (!personas.enabled()) throw new Error("personalities are turned off");
      if (!agentPolicy().enabled) throw new Error("agent sessions are disabled on this device");
      if (personas.view().busy) throw new Error("another personality is being worked on");
      const engine = p.agent ? { agent: p.agent as string, ...(p.model ? { model: p.model as string } : {}) } : personas.lastEngine();
      if (!engine) throw new Error("this needs a coding agent on the device");
      if (!personas.canRun(engine)) throw new Error("that agent is not installed on this device");
      (m === "persona.scout" ? personas.scout(logger, engine, { wish: p.wish as string }) : personas.develop(logger, engine, p.id as string, p.how as "deepen" | "portrait", "", true)).catch((e) => logger.warn(`personality: ${(e as Error).message}`));
      return { ok: true };
    case "chat.thread": return chat.poll(p.thread as string, p.rev as number);
    case "chat.image": return chat.image(p.id as string);
    case "chat.media": return chat.media(p.id as string, p.offset as number | undefined);
    case "chat.tree": return chat.tree(p.thread as string, p.q as string | undefined);
    case "chat.move": return (await import("./places.ts")).moveMessage(logger, p.thread as string, p.turn as string, p.to as string | undefined);
    case "chat.unshare": return chat.unshare(p.thread as string, p.note as string);
    case "chat.mentor": return chat.enableMentor(p.thread as string);
    case "chat.mentorProfile": return chat.setMentorProfile(p.thread as string, { goal: p.goal as string, preferences: p.preferences as string, reflection: p.reflection as string });
    case "chat.autoContinue": return chat.setAutoContinue(logger, p.thread as string, p.enabled as boolean);
    case "chat.resolve": return chat.setResolved(p.thread as string, p.resolved as boolean);
    case "chat.rename": return chat.rename(p.thread as string, p.title as string);
    case "chat.stop": return chat.stop(logger, p.thread as string);
    case "chat.compact": return chat.compact(logger, p.thread as string);
    case "chat.delete": return chat.del(logger, p.thread as string);
    case "chat.widget": return chat.widgetEvent(logger, p.thread as string, p.widget as string, p.data as string);
    case "chat.answer": return chat.answer(logger, p.thread as string, p.ask as string, p.answer as string);
    case "chat.secret": return chat.secret(logger, p.thread as string, p.ask as string, p.value);
    case "chat.process.stop": return chat.processStop(p.thread as string, p.id as string);
    case "chat.process.logs": return p.wait === undefined ? chat.processLogs(p.thread as string, p.id as string, p.tail as number)
      : chat.followProcess(p.thread as string, p.id as string, { after: p.after as number, rev: p.rev as number, wait: p.wait as number, tail: p.tail as number });
    case "chat.wait.cancel": return chat.cancelWait(p.thread as string, p.id as string);
    case "chat.checkpoint.restore": return chat.restoreCheckpoint(logger, p.thread as string, p.id as string);
    case "tools.list": return tools.listViews();
    case "tools.save": return tools.save(p);
    case "tools.delete": return tools.remove(p.id as string);
    case "tools.run": {
      const t = tools.list().find((x) => x.id === p.id);
      if (!t) throw new Error("unknown tool");
      const r = await tools.run(t, p.input, root());
      logger.info(`tool ${t.name} (${t.kind}) tested from the dashboard: ${r.ok ? "ok" : "failed"}`);
      return r;
    }
    case "chat.transcript": return chat.transcript(p.thread as string, p.max as number);
    case "chat.export": return chat.exportThread(p.thread as string, p.fork === true);
    case "chat.import.chunk": return chat.importChunk(p.upload as string, p.seq as number, p.total as number, p.data as string);
    case "chat.import": return chat.importThread(logger, p as any);
    case "chat.native.list": return chat.nativeSessions(p.ws as string, p.agent as string);
    case "chat.native.import": return chat.importNative(logger, p as any);
    case "chat.handedover": return chat.handedOver(logger, p.thread as string, p.to as any, p.remove === true);
    case "continuous.list": return continuous.list(p.ws as string);
    case "continuous.patch": return continuous.patch(p.task as string, p.proposal as string);
    case "continuous.attachment": return continuous.attachment(p.task as string, p.proposal as string, p.revision as number, p.attachment as string);
    case "continuous.patch.file": return continuous.patchFile(p.task as string, p.proposal as string, p.file as string, p.side as "after" | "before" | undefined);
    case "continuous.edit.upload": return continuous.editUpload(p.upload as string, p.seq as number, p.total as number, p.data as string);
    case "continuous.patch.edit": return continuous.editPatch(logger, p.task as string, p.proposal as string, typeof p.file === "string" ? p.file : undefined,
      p.revert === true ? { revert: true } : Array.isArray(p.hunks) ? { dropHunks: p.hunks as { file: string; hunk: number }[] } : { upload: p.upload as string }, p.revision as number);
    case "continuous.review.comment": return continuous.addReviewComment(logger, p.task as string, p.proposal as string, p.revision as number, p.file as string, p.line as number, p.side as "before" | "after", p.text as string);
    case "continuous.review.attach": return continuous.attachReviewImage(logger, p.task as string, p.proposal as string, p.revision as number, p.upload as string, p.name as string);
    case "continuous.upload": return continuous.upload(p.upload as string, p.seq as number, p.total as number, p.data as string);
    case "continuous.start": return continuous.start(logger, p.ws as string, p.upload as string);
    case "continuous.pause": return continuous.pause(logger, p.task as string);
    case "continuous.resume": return continuous.resume(logger, p.task as string);
    case "continuous.stop": return continuous.stop(logger, p.task as string);
    case "continuous.rework": return continuous.rework(logger, p.task as string, p.proposal as string, p.comment as string);
    case "continuous.approve": return continuous.approve(logger, p.task as string, p.proposal as string, p.branch as string);
    case "continuous.publish": return continuous.publish(logger, p.task as string, p.proposal as string, p.remote as string | undefined);
    case "continuous.reject": return continuous.reject(logger, p.task as string, p.proposal as string, p.comment as string | undefined);
    case "continuous.proposal.delete": return continuous.deleteRejectedProposal(logger, p.task as string, p.proposal as string);
    case "continuous.delete": return continuous.removeTask(logger, p.task as string);
    case "workspace.notes.list": return workspaceNotes.list(p.ws as string);
    case "notes.query": return workspaceNotes.queryNotes(p as unknown as workspaceNotes.NotesQuery);
    case "workspace.storage": return continuous.storage(p.ws as string);
    case "workspace.worktree.delete": return continuous.deleteWorktree(logger, p.ws as string, p.task as string, p.token as string);
    case "workspace.git.maintain": return continuous.maintainGit(logger, p.ws as string, p.action as "prune" | "gc");
    case "workspace.notes.save": return workspaceNotes.save(p.ws as string, p.id as string | undefined, p.title as string, p.content as string);
    case "workspace.notes.delete": return workspaceNotes.remove(p.ws as string, p.id as string);
    case "fs.tree": return fsx.tree(root(), p.path as string);
    case "fs.caps": {
      const entry = ws.get(p.ws as string);
      const own = ownerPolicy();
      const fw = filesPolicy();
      return { write: fw.write && !own.readOnly, policyWrite: fw.write, readOnly: own.readOnly, isGit: existsSync(join(entry.path, ".git")) };
    }
    case "fs.find": return search.find(root(), p.q as string, p as search.FindOpts);
    case "fs.grep": return search.grep(root(), p as search.GrepOpts);
    case "fs.clipboard": return fsx.clipboardFile(root(), p.path as string);
    case "fs.read": return fsx.read(root(), p.path as string);
    case "fs.raw": return fsx.raw(root(), p.path as string, p.offset as number | undefined);
    case "fs.write.upload": return fsx.writeUpload(p.ws as string, p.upload as string, p.seq as number, p.total as number, p.data as string);
    case "fs.write": {
      const bytes = typeof p.upload === "string" ? fsx.takeWriteUpload(p.ws as string, p.upload) : Buffer.from(p.content as string, "utf8");
      return fsx.writeFile(root(), p.path as string, bytes, { createOnly: p.createOnly === true, expectedMtime: p.expectedMtime as number | undefined, force: p.force === true });
    }
    case "fs.mkdir": return fsx.mkdir(root(), p.path as string);
    case "fs.rename": return fsx.renamePath(root(), p.from as string, p.to as string);
    case "fs.delete": return fsx.deletePath(root(), p.path as string);
    case "remote.p2p": return p2p.handleOffer(logger, p.sdp as string);
    case "remote.fs": return p2p.executeRemoteFs(p as p2p.RemoteFsParams);
    default: throw new Error("unknown method");
  }
}
