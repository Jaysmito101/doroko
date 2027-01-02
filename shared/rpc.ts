// RPC contract between dashboard -> server -> daemon.
// Validated on BOTH the server and the daemon: the daemon never trusts the server.
// There is deliberately NO generic "run command" method; every operation is an explicit allowlisted verb.

import { CARRY, CARRY_BRANCH, CLONE_URL, OID } from "./carry.ts";
import { isRecoveryCopy } from "./recovery.ts";
import { RELAY_ID } from "./relay.ts";
import { MAX_TAGS, PERSONA, cleanPersona, cleanSettings } from "./persona.ts";
import { DESK, ROOM } from "./desk.ts";
import { pollChange } from "./poll.ts";
import { flowInput, flowRules } from "./channelflow.ts";
import { type ChannelWorkspace, CARD, CHANNEL, CHANNEL_AGENT, CHANNEL_WS, channelName, isCardState, isPriority } from "./channel.ts";
import { LIMITS } from "./agentchat.ts";
import { YOU, isEmote } from "./follow.ts";
import { isRule, parsePush, parseQuiet } from "./alerts.ts";
import { isMeetMode, parseMeet, relayList } from "./meet.ts";
import { parseRelay } from "./turn.ts";
import { BRIDGE_LIMITS, validateToolInput } from "./bridge.ts";
import { ASSIST_LIMITS, MOST_LINES } from "./assist.ts";
import { ASK_LIMITS, validSecretValue } from "./asks.ts";
import { AGENT_IDS, CAL_LIMITS, validTarget, validateEventInput } from "./calendar.ts";
import { isPqEnvelope, isPqOffer } from "./pqc.ts";
import { validDataChannelSdp, validDesktopSdp, validDesktopSession } from "./protocol.ts";
import { validWidgetEvent } from "./widget.ts";
import { RTC_ID, validIceServers } from "./rtcrpc.ts";
import { cleanApproval, isCliRequest, isUpdateApproval, type UpdateApproval } from "./updateapproval.ts";
import { isAccountCred, isClientProof, isInboxRecordShape, isPqRootShape, isRevocations } from "./account.ts";
import { isPqSignature } from "./pqsig.ts";

export type RpcParams = Record<string, unknown>;

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const HEX16 = /^[0-9a-f]{16}$/;
/** What git.blob may read from: HEAD, the index, or one commit (optionally its first parent: "abc1234^"). Nothing else, so no revision syntax is accepted. */
export const BLOB_REV = /^(HEAD|index|[0-9a-f]{7,40}\^?)$/;
const HASH = /^[0-9a-f]{7,64}$/;
const CTRL = /[\x00-\x1f\x7f]/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Relative path inside a workspace: forward slashes only, no "..", no absolute, no ".git" component. */
export function relPath(v: unknown, allowEmpty = false): string | null {
  if (typeof v !== "string" || v.length > 1024 || CTRL.test(v) || v.includes("\\")) return null;
  if (v === "") return allowEmpty ? "" : null;
  if (v.startsWith("/") || /^[A-Za-z]:/.test(v)) return null;
  const parts = v.split("/");
  for (const p of parts) if (p === "" || p === "." || p === ".." || p.toLowerCase() === ".git") return null;
  return parts.join("/");
}

/** Branch / ref names: conservative subset of git's rules; never starts with "-". */
export function refName(v: unknown): string | null {
  if (typeof v !== "string" || v.length < 1 || v.length > 200) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(v)) return null;
  if (v.includes("..") || v.includes("//") || v.endsWith("/") || v.endsWith(".lock") || v.endsWith(".") || v.includes("@{")) return null;
  return v;
}

const int = (v: unknown, min: number, max: number, dflt: number): number | null => {
  if (v === undefined) return dflt;
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
};

function remoteName(v: unknown): string | null {
  return typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v) && !v.endsWith(".") && !v.endsWith(".lock") ? v : null;
}

/** Network remotes only. Credentials must come from the device's Git credential helper or SSH agent, never a saved URL. */
function remoteUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length < 8 || v.length > 2048 || CTRL.test(v) || /\s/.test(v)) return null;
  try {
    const url = new URL(v);
    if (!url.hostname || url.password || url.search || url.hash || !url.pathname || url.pathname.split("/").some((part) => part === "..")) return null;
    if (url.protocol === "https:") return url.username ? null : v;
    if (url.protocol === "ssh:") return url.username && !/^[A-Za-z0-9._-]{1,32}$/.test(url.username) ? null : v;
    return null;
  } catch {
    const scp = /^(?:[A-Za-z0-9._-]{1,32}@)?[A-Za-z0-9.-]{1,253}:([A-Za-z0-9_./~+-]{1,1700})$/.exec(v);
    return scp && !scp[1]!.split("/").some((part) => part === "..") ? v : null;
  }
}

/** The most one speed test request moves either way. */
export const SPEED_MAX_BYTES = 8 * 1024 * 1024;

export const RPC_TIMEOUT_MS: Record<string, number> = {
  "net.speed": 90_000, "backup.read": 90_000, "assist.complete": 95_000, "assist.commit": 120_000, "assist.models": 90_000,
  "channel.flow": 180_000, "desktop.monitors": 30_000, "git.fetch": 90_000, "git.pull": 90_000, "git.push": 90_000, "git.carry.look": 60_000, "git.pr.ready": 60_000, "git.carry.find": 60_000, "git.carry.pack": 180_000, "git.carry.push": 240_000, "git.carry.drop": 70_000, "git.carry.apply": 300_000, "git.submodule.add": 180_000, "git.submodule.init": 300_000, "git.submodule.update": 300_000,
  "git.commit": 60_000, "agents.usage": 90_000, "agents.detect": 30_000, "agent.models": 90_000, "continuous.start": 90_000, "continuous.approve": 240_000, "continuous.publish": 90_000, "continuous.patch.edit": 120_000, "workspace.storage": 180_000, "workspace.git.maintain": 620_000, "tools.run": 610_000, "chat.send": 30_000, "chat.queue.send": 30_000, "chat.undo": 60_000, "chat.checkpoint.restore": 180_000, "chat.secret": 30_000, "desktop.start": 60_000, "chat.export": 60_000, "chat.import": 60_000, "chat.native.list": 30_000, "chat.native.import": 60_000, "e2e.rpc": 620_000, "peer.open": 30_000, "peer.rpc": 170_000,
};
export const RPC_DEFAULT_TIMEOUT_MS = 20_000;

/** Returns normalized params, or null if the call is not allowed / malformed. */
/** A read of notes on this device by an agent on another of the owner's devices (after the person approved it there). */
export function validNotesQuery(p: unknown): { op: "list" | "search" | "read"; ws?: string; query?: string; context?: number; limit?: number; id?: string; from?: number; lines?: number } | null {
  if (!isObj(p) || (p.op !== "list" && p.op !== "search" && p.op !== "read")) return null;
  const int = (v: unknown, lo: number, hi: number) => v === undefined || (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi);
  const line = (v: unknown, max: number) => v === undefined || (typeof v === "string" && v.length > 0 && v.length <= max && !CTRL.test(v));
  if (!line(p.ws, 100) || !line(p.query, 200) || !int(p.context, 0, 3) || !int(p.limit, 1, 50) || !int(p.from, 1, 100_000) || !int(p.lines, 1, 200)) return null;
  if (p.id !== undefined && (typeof p.id !== "string" || !HEX16.test(p.id))) return null;
  if (p.op === "search" && !p.query) return null;
  if (p.op === "read" && !p.id) return null;
  const out: Record<string, unknown> = { op: p.op };
  for (const k of ["ws", "query", "context", "limit", "id", "from", "lines"]) if (p[k] !== undefined) out[k] = p[k];
  return out as ReturnType<typeof validNotesQuery>;
}

export function validateRpc(method: unknown, raw: unknown): RpcParams | null {
  if (typeof method !== "string") return null;
  const p = raw === undefined ? {} : raw;
  if (!isObj(p)) return null;
  const ws = (): string | null => (typeof p.ws === "string" && ID.test(p.ws) ? p.ws : null);

  switch (method) {
    case "peer.open": { // end-to-end encrypted peer channel (daemon/peer.ts): the server only relays these; the device checks everything
      const from = typeof p.from === "string" && ID.test(p.from) ? p.from : null;
      return from && isPqOffer(p.offer) && typeof p.sig === "string" && /^[0-9a-f]{128}$/.test(p.sig) ? { from, offer: p.offer, sig: p.sig, ...(isPqSignature(p.pq) ? { pq: p.pq } : {}), ...(isAccountCred(p.cred) ? { cred: p.cred } : {}) } : null;
    }
    case "peer.rpc": {
      const from = typeof p.from === "string" && ID.test(p.from) ? p.from : null;
      return from && isPqEnvelope(p.env, 400_000) ? { from, env: p.env } : null;
    }
    case "tunnel.kill": { // revoking: close one tunnel opened from this device
      const local = typeof p.local === "number" && Number.isInteger(p.local) && p.local >= 1 && p.local <= 65535 ? p.local : null;
      return local === null ? null : { local };
    }
    case "tunnel.unexpose": { // revoking: stop exposing a port on this device (connections already open through it end too)
      const port = typeof p.port === "number" && Number.isInteger(p.port) && p.port >= 1 && p.port <= 65535 ? p.port : null;
      return port === null ? null : { port };
    }
    case "logs.read":
      if (!Number.isInteger(p.limit) || Number(p.limit) < 1 || Number(p.limit) > 200 ||
          !["", "info", "warn", "error"].includes(String(p.level ?? "")) ||
          String(p.q ?? "").length > 512 || [p.before, p.after].some(n => n !== undefined && (!Number.isSafeInteger(n) || Number(n) < 0))) return null;
      return { limit: p.limit, level: p.level, q: p.q, before: p.before, after: p.after };
    case "logs.clear":
      return [0, 1, 7].includes(Number(p.days)) && typeof p.days === "number" ? { days: p.days } : null;
    case "inbox.list": case "alerts.get": case "turn.get": case "meet.get": return {};
    case "turn.set": { // add one relay, or remove one
      if (Object.keys(p).length !== 1) return null;
      if ("remove" in p) return typeof p.remove === "string" && HEX16.test(p.remove) ? { remove: p.remove } : null;
      const add = parseRelay(p.add);
      return add ? { add } : null;
    }
    case "meet.set": { // how devices are found, the list of relays, or both
      const relays = p.relays === undefined ? undefined : relayList(p.relays);
      if (relays === null || (p.mode !== undefined && !isMeetMode(p.mode)) || (relays === undefined && p.mode === undefined)) return null;
      return { ...(p.mode !== undefined ? { mode: p.mode } : {}), ...(relays ? { relays } : {}) };
    }
    case "activity.list": return Number.isInteger(p.limit) && Number(p.limit) >= 1 && Number(p.limit) <= 200 ? { limit: p.limit } : null;
    case "chat.seen": { // conversations up to when they were read, and since when this browser keeps track
      const at = p.at === undefined ? {} : p.at, ms = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;
      return isObj(at) && Object.keys(at).length <= 400 && Object.entries(at).every(([id, v]) => HEX16.test(id) && ms(v)) && (p.since === undefined || ms(p.since)) ? { at, ...(p.since ? { since: p.since } : {}) } : null;
    }
    case "alerts.set": { // exactly one change at a time
      const chat = isObj(p.chat) && typeof p.chat.id === "string" && HEX16.test(p.chat.id) && isRule(p.chat.rule) ? { id: p.chat.id, rule: p.chat.rule } : null;
      const id = (v: unknown) => typeof v === "string" && HEX16.test(v);
      if (Object.keys(p).length !== 1) return null;
      if ("quiet" in p) return p.quiet === null || parseQuiet(p.quiet) ? { quiet: p.quiet } : null;
      if ("chat" in p) return chat ? { chat } : null;
      if ("push" in p) { const push = parsePush(p.push); return push ? { push } : null; }
      return "drop" in p ? id(p.drop) ? { drop: p.drop } : null : id(p.test) ? { test: p.test } : null;
    }
    case "inbox.update":
      return Array.isArray(p.ids) && p.ids.length <= 100 && p.ids.every(Number.isSafeInteger) && typeof p.clear === "boolean"
        ? { ids: p.ids, clear: p.clear } : null;
    case "vault.read": return {};
    case "vault.write":
      return typeof p.slot === "string" && /^[a-f0-9]{64}$/.test(p.slot) && typeof p.value === "string" && /^[A-Za-z0-9+/=]{40,65536}$/.test(p.value) ? { slot: p.slot, value: p.value } : null;
    case "mesh.set":
      if (typeof p.id !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(p.id) || typeof p.value !== "string") return null;
      if (p.field === "favorite" ? !["on", "off"].includes(p.value) :
          (p.field !== "name" && p.field !== "group") || !/^[^\x00-\x1f\x7f]{0,64}$/u.test(p.value)) return null;
      return { id: p.id, field: p.field, value: p.value };
    case "mesh.list":
    case "network.status":
    case "tunnel.status":
    case "tunnel.killAll":
    case "agents.detect":
    case "terminal.shells":
    case "desktop.monitors":
    case "local.probe":
    case "ws.list":
      return {};
    case "agents.usage": {
      if (p.agent !== undefined && !(AGENT_IDS as readonly string[]).includes(p.agent as string)) return null;
      if (p.refresh !== undefined && typeof p.refresh !== "boolean") return null;
      return { ...(p.agent !== undefined && { agent: p.agent }), ...(p.refresh !== undefined && { refresh: p.refresh }) };
    }
    case "net.speed": { // a speed test over the dashboard's direct channel: the device sends, or takes, this many bytes of nothing
      const bytes = typeof p.bytes === "number" && Number.isInteger(p.bytes) && p.bytes >= 1024 && p.bytes <= SPEED_MAX_BYTES ? p.bytes : null;
      if (bytes === null) return null;
      if (p.dir === "down") return { dir: "down", bytes };
      return p.dir === "up" && typeof p.data === "string" && p.data.length === bytes ? { dir: "up", bytes, data: p.data } : null;
    }
    case "agent.models":
      return ["claude-code", "codex", "opencode", "antigravity"].includes(p.agent as string) ? { agent: p.agent } : null;
    case "ws.browse": {
      const path = p.path === undefined ? "" : p.path;
      if (typeof path !== "string" || path.length > 1024 || CTRL.test(path)) return null;
      if (p.hidden !== undefined && typeof p.hidden !== "boolean") return null;
      return { path, hidden: p.hidden === true };
    }
    case "ws.add": {
      if (typeof p.path !== "string" || !p.path || p.path.length > 1024 || CTRL.test(p.path)) return null;
      return { path: p.path };
    }
    case "ws.remove": { const w = ws(); return w ? { ws: w } : null; }
    case "ws.clone": {
      if (typeof p.url !== "string" || p.url.length > 300) return null;
      if (!CLONE_URL.test(p.url)) return null;
      return { url: p.url };
    }
    case "git.status":
    case "git.branches":
    case "git.remotes":
    case "git.submodule.list":
      { const w = ws(); return w ? { ws: w } : null; }
    case "git.fetch": {
      const w = ws(), remote = p.remote === undefined ? undefined : remoteName(p.remote);
      return w && remote !== null ? { ws: w, ...(remote ? { remote } : {}) } : null;
    }
    case "git.remote.add":
    case "git.remote.set-url": {
      const w = ws(), name = remoteName(p.name), url = remoteUrl(p.url);
      return w && name && url ? { ws: w, name, url } : null;
    }
    case "git.remote.remove": {
      const w = ws(), name = remoteName(p.name);
      return w && name ? { ws: w, name } : null;
    }
    case "git.submodule.init":
    case "git.submodule.sync":
    case "git.submodule.remove": {
      const w = ws(), path = p.path === undefined ? undefined : relPath(p.path);
      if (!w || path === null || (method === "git.submodule.remove" && !path)) return null;
      return { ws: w, ...(path ? { path } : {}) };
    }
    case "git.submodule.update": {
      const w = ws(), path = p.path === undefined ? undefined : relPath(p.path);
      if (!w || path === null || (p.mode !== undefined && p.mode !== "recorded" && p.mode !== "latest")) return null;
      return { ws: w, ...(path ? { path } : {}), mode: p.mode === "latest" ? "latest" : "recorded" };
    }
    case "git.submodule.add": {
      const w = ws(), path = relPath(p.path), url = remoteUrl(p.url);
      const branch = p.branch === undefined ? undefined : refName(p.branch);
      if (!w || !path || !url || branch === null) return null;
      return { ws: w, path, url, ...(branch ? { branch } : {}) };
    }
    case "git.push": {
      const w = ws(), remote = p.remote === undefined ? undefined : refName(p.remote);
      return w && remote !== null ? { ws: w, ...(remote ? { remote } : {}) } : null;
    }
    case "git.pull": {
      const w = ws();
      if (!w || (p.mode !== undefined && p.mode !== "ff-only" && p.mode !== "merge")) return null;
      return { ws: w, mode: p.mode === "merge" ? "merge" : "ff-only" };
    }
    case "git.undo": { const w = ws(); return w ? { ws: w } : null; }
    case "git.op.abort": { const w = ws(); return w ? { ws: w } : null; }
    case "git.op.continue": {
      const w = ws();
      if (!w) return null;
      if (p.message === undefined) return { ws: w };
      if (typeof p.message !== "string" || p.message.length > 4000 || p.message.includes("\0")) return null;
      return p.message.trim() ? { ws: w, message: p.message.trim() } : { ws: w };
    }
    case "git.blob": {
      const w = ws(); const path = relPath(p.path);
      return w && path && typeof p.rev === "string" && BLOB_REV.test(p.rev) ? { ws: w, path, rev: p.rev } : null;
    }
    case "git.revert":
    case "git.cherrypick":
    case "git.show": {
      const w = ws();
      return w && typeof p.commit === "string" && HASH.test(p.commit) ? { ws: w, commit: p.commit } : null;
    }
    case "git.tag.list": { const w = ws(); return w ? { ws: w } : null; }
    case "git.tag.create": {
      const w = ws(); const name = refName(p.name);
      const commit = p.commit === undefined ? undefined : (typeof p.commit === "string" && HASH.test(p.commit) ? p.commit : null);
      const message = p.message === undefined ? undefined : (typeof p.message === "string" && p.message.length <= 200 && !CTRL.test(p.message) ? p.message.trim() : null);
      if (!w || !name || commit === null || message === null) return null;
      return { ws: w, name, ...(commit ? { commit } : {}), ...(message ? { message } : {}) };
    }
    case "git.tag.delete": { const w = ws(); const name = refName(p.name); return w && name ? { ws: w, name } : null; }
    case "git.conflicts": { const w = ws(); const path = relPath(p.path); return w && path ? { ws: w, path } : null; }
    case "git.resolve": {
      const w = ws(); const path = relPath(p.path);
      if (!w || !path) return null;
      if (p.mode !== undefined) return p.mode === "ours" || p.mode === "theirs" ? { ws: w, path, mode: p.mode } : null; // whole file from one side
      if (!Array.isArray(p.choices) || p.choices.length < 1 || p.choices.length > 500 || !p.choices.every((c) => c === "ours" || c === "theirs" || c === "both")) return null;
      return { ws: w, path, choices: p.choices }; // block by block: the caller only ever picks sides, never supplies content
    }
    case "editor.list": case "assist.agents": return {};
    case "assist.cancel": return typeof p.id === "string" && HEX16.test(p.id) ? { id: p.id } : null;
    case "assist.models": return AGENT_IDS.includes(p.agent as never) ? { agent: p.agent } : null;
    case "assist.complete": case "assist.commit": {
      const text = (v: unknown, most: number): v is string => typeof v === "string" && v.length <= most, L = ASSIST_LIMITS;
      if (typeof p.id !== "string" || !HEX16.test(p.id) || !text(p.root, 1024) || CTRL.test(p.root) || !AGENT_IDS.includes(p.agent as never)) return null;
      if ((p.model !== undefined && (typeof p.model !== "string" || !/^[\w][\w.:/@[\]+-]{0,119}$/.test(p.model))) || (p.effort !== undefined && (typeof p.effort !== "string" || !/^[a-z]{1,16}$/.test(p.effort)))) return null;
      const who = { id: p.id, root: p.root, agent: p.agent, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}) };
      if (method === "assist.commit") { const history = int(p.history, 0, L.history, 15); return history !== null && text(p.draft, L.draft) && text(p.rules, L.rules) ? { ...who, history, draft: p.draft, rules: p.rules } : null; }
      const path = relPath(p.path);
      const lines = int(p.lines, 1, MOST_LINES, 12); // the editor of 0.5.56 says it otherwise
      if (!path || lines === null || typeof p.lang !== "string" || !/^[\w.+#-]{1,40}$/.test(p.lang) || !text(p.before, L.before) || !text(p.after, L.after) || !Array.isArray(p.more) || p.more.length > L.pieces) return null;
      const more = p.more.map((x: unknown) => isObj(x) && text(x.what, 60) && !CTRL.test(x.what) && text(x.text, L.piece) && (x.path === undefined || relPath(x.path)) ? { what: x.what, text: x.text, ...(x.path ? { path: x.path } : {}) } : null);
      return more.includes(null) ? null : { ...who, path, lang: p.lang, before: p.before, after: p.after, lines, edits: p.edits === true, ...(p.only === true ? { only: true } : {}), more };
    }
    case "editor.set": return typeof p.pk === "string" && /^[0-9a-f]{64}$/.test(p.pk) && typeof p.trust === "boolean" ? { pk: p.pk, trust: p.trust } : null;
    case "backup.start": return [p.salt, p.part].every((x) => typeof x === "string" && /^[0-9a-f]{32}$/.test(x)) && typeof p.key === "string" && /^[0-9a-f]{64}$/.test(p.key) ? { key: p.key, salt: p.salt, part: p.part } : null;
    case "backup.read": case "backup.end":
      if (typeof p.id !== "string" || !/^[0-9a-f]{16}$/.test(p.id)) return null;
      return method === "backup.end" ? { id: p.id } : Number.isSafeInteger(p.offset) && (p.offset as number) >= 0 ? { id: p.id, offset: p.offset } : null;
    case "git.pr.ready": { const w = ws(); return w ? { ws: w } : null; } // can finished cards become pull requests?
    case "git.carry.look": { // the files of a handover (shared/carry.ts)
      const w = ws(), branch = p.branch === undefined || p.branch === "" ? "" : refName(p.branch);
      if (!w || branch === null) return null;
      if (p.commits === undefined) return { ws: w };
      return Array.isArray(p.commits) && p.commits.length <= CARRY.commits && p.commits.every((c) => typeof c === "string" && OID.test(c)) ? { ws: w, branch, commits: p.commits } : null;
    }
    case "git.carry.find": {
      if (!Array.isArray(p.keys) || p.keys.length > 20 || !p.keys.every((k) => typeof k === "string" && /^[0-9a-f]{32}$/.test(k))) return null;
      if (p.commit !== undefined && (typeof p.commit !== "string" || !OID.test(p.commit))) return null;
      return { keys: p.keys, ...(p.commit ? { commit: p.commit } : {}) };
    }
    case "git.carry.pack": { const w = ws(); return w && typeof p.base === "string" && OID.test(p.base) ? { ws: w, base: p.base } : null; }
    case "git.carry.push": { const w = ws(), remote = refName(p.remote); return w && remote ? { ws: w, remote } : null; }
    case "git.carry.drop": { const w = ws(); return w && typeof p.temp === "string" && CARRY_BRANCH.test(p.temp) ? { ws: w, temp: p.temp } : null; }
    case "git.carry.apply": {
      const w = ws(), branch = p.branch === undefined || p.branch === "" ? "" : refName(p.branch);
      if (!w || branch === null || typeof p.from !== "string" || !p.from.trim() || p.from.length > 64 || CTRL.test(p.from)) return null;
      const into = { ws: w, from: p.from, ...(branch ? { branch } : {}) };
      if (p.upload !== undefined) return typeof p.upload === "string" && HEX16.test(p.upload) && typeof p.base === "string" && OID.test(p.base) ? { ...into, upload: p.upload, base: p.base } : null;
      const remote = refName(p.remote);
      return remote && typeof p.temp === "string" && CARRY_BRANCH.test(p.temp) && typeof p.commit === "string" && OID.test(p.commit) ? { ...into, remote, temp: p.temp, commit: p.commit } : null;
    }
    case "git.log": {
      const w = ws(); const limit = int(p.limit, 1, 100, 30); const skip = int(p.skip, 0, 100000, 0);
      const ref = p.ref === undefined ? undefined : refName(p.ref);
      const path = p.path === undefined ? undefined : relPath(p.path);
      if (!w || limit === null || skip === null || ref === null || path === null) return null;
      return { ws: w, limit, skip, ...(ref ? { ref } : {}), ...(path ? { path } : {}) };
    }
    case "git.diff": {
      const w = ws();
      if (!w || (p.mode !== "working" && p.mode !== "staged" && p.mode !== "commit")) return null;
      const path = p.path === undefined ? undefined : relPath(p.path);
      if (path === null) return null;
      let commit: string | undefined;
      if (p.mode === "commit") { if (typeof p.commit !== "string" || !HASH.test(p.commit)) return null; commit = p.commit; }
      return { ws: w, mode: p.mode, ...(path ? { path } : {}), ...(commit ? { commit } : {}) };
    }
    case "git.stage":
    case "git.unstage":
    case "git.discard": {
      const w = ws();
      if (!w || !Array.isArray(p.paths) || p.paths.length < 1 || p.paths.length > 200) return null;
      const paths = p.paths.map((x) => relPath(x));
      if (paths.some((x) => x === null)) return null;
      return { ws: w, paths };
    }
    case "git.commit": {
      const w = ws();
      if (!w || (p.amend !== undefined && typeof p.amend !== "boolean")) return null;
      const amend = p.amend === true;
      if (p.message === undefined && amend) return { ws: w, message: "", amend }; // amend, keeping the message
      if (typeof p.message !== "string") return null;
      const message = p.message.trim();
      if ((!message && !amend) || message.length > 4000 || message.includes("\0")) return null;
      return { ws: w, message, ...(amend ? { amend } : {}) };
    }
    case "git.checkout": {
      const w = ws(); const branch = refName(p.branch);
      if (p.detach !== undefined && typeof p.detach !== "boolean") return null;
      return w && branch ? { ws: w, branch, ...(p.detach === true ? { detach: true } : {}) } : null;
    }
    case "git.branch.create": {
      const w = ws(); const name = refName(p.name);
      const from = p.from === undefined ? undefined : refName(p.from);
      if (!w || !name || from === null) return null;
      return { ws: w, name, ...(from ? { from } : {}) };
    }
    case "git.branch.delete": {
      const w = ws(); const name = refName(p.name);
      return w && name ? { ws: w, name } : null;
    }
    case "git.merge": {
      const w = ws(); const name = refName(p.name);
      if (!w || !name || (p.mode !== undefined && p.mode !== "ff-only" && p.mode !== "merge")) return null;
      return { ws: w, name, mode: p.mode === "merge" ? "merge" : "ff-only" };
    }
    case "local.action": {
      const w = ws();
      if (!w || typeof p.id !== "string" || !/^[a-f0-9]{48}$/.test(p.id) || typeof p.proof !== "string" || !/^[a-f0-9]{64}$/.test(p.proof) ||
          typeof p.action !== "string" || !["editor", "reveal", "terminal", "launch", "media"].includes(p.action) ||
          typeof p.path !== "string" || (p.path && relPath(p.path) !== p.path) ||
          typeof p.line !== "number" || !Number.isSafeInteger(p.line) || p.line < 0) return null;
      return { ws: w, id: p.id, proof: p.proof, action: p.action, path: p.path, line: p.line };
    }
    case "fs.tree": {
      const w = ws(); const path = relPath(p.path === undefined ? "" : p.path, true);
      return w && path !== null ? { ws: w, path } : null;
    }
    case "fs.caps": {
      const w = ws();
      return w ? { ws: w } : null;
    }
    case "fs.find": {
      const w = ws();
      if (!w || typeof p.q !== "string" || p.q.length < 1 || p.q.length > 100 || CTRL.test(p.q) || (p.dirs !== undefined && typeof p.dirs !== "boolean")) return null;
      // Pages: `offset` is the `next` of the answer before.
      const offset = int(p.offset, 0, 1_000_000, 0), limit = int(p.limit, 1, 200, 100);
      if (offset === null || limit === null) return null;
      return { ws: w, q: p.q, ...(p.dirs ? { dirs: true } : {}), ...(p.offset !== undefined ? { offset } : {}), ...(p.limit !== undefined ? { limit } : {}) };
    }
    case "fs.grep": {
      const w = ws();
      if (!w || typeof p.q !== "string" || p.q.length < 1 || p.q.length > 200 || CTRL.test(p.q)) return null;
      for (const k of ["caseSensitive", "regex", "wholeWord"] as const) if (p[k] !== undefined && typeof p[k] !== "boolean") return null;
      let include: string | undefined;
      if (p.include !== undefined) {
        if (typeof p.include !== "string" || p.include.length > 120 || CTRL.test(p.include) || p.include.includes("..")) return null;
        const inc = p.include.trim();
        if (inc) {
          if (!/^[A-Za-z0-9_.*?,/\s!-]+$/.test(inc)) return null;
          include = inc;
        }
      }
      // Pages: `after` is the `next` of the answer before (a file, and the last line of it that was handled).
      const limit = int(p.limit, 1, 200, 100);
      if (limit === null) return null;
      let after: { path: string; line: number } | undefined;
      if (p.after !== undefined) {
        const a = p.after as { path?: unknown; line?: unknown } | null;
        const path = a && typeof a === "object" ? relPath(a.path) : null;
        if (!path || !Number.isInteger(a!.line) || (a!.line as number) < 0 || (a!.line as number) > 1_000_000_000) return null;
        after = { path, line: a!.line as number };
      }
      return {
        ws: w, q: p.q,
        ...(p.caseSensitive ? { caseSensitive: true } : {}),
        ...(p.regex ? { regex: true } : {}),
        ...(p.wholeWord ? { wholeWord: true } : {}),
        ...(include ? { include } : {}),
        ...(p.limit !== undefined ? { limit } : {}),
        ...(after ? { after } : {}),
      };
    }
    case "fs.write.upload": {
      const w = ws();
      const seq = int(p.seq, 0, 239, 0), total = int(p.total, 1, 240, 1);
      if (!w || typeof p.upload !== "string" || !HEX16.test(p.upload) || seq === null || total === null || seq >= total) return null;
      if (typeof p.data !== "string" || p.data.length > 12 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) return null;
      return { ws: w, upload: p.upload, seq, total, data: p.data };
    }
    case "fs.write": {
      const w = ws(); const path = relPath(p.path);
      if (!w || !path || path !== p.path) return null;
      if (p.expectedMtime !== undefined && (typeof p.expectedMtime !== "number" || !Number.isFinite(p.expectedMtime) || p.expectedMtime < 0)) return null;
      if (p.force !== undefined && typeof p.force !== "boolean") return null;
      if (p.createOnly !== undefined && typeof p.createOnly !== "boolean") return null;
      const baseOut = { ws: w, path, ...(p.createOnly && { createOnly: true }), ...(p.expectedMtime !== undefined ? { expectedMtime: p.expectedMtime } : {}), ...(p.force ? { force: true } : {}) };
      if (typeof p.upload === "string" && HEX16.test(p.upload) && p.content === undefined) return { ...baseOut, upload: p.upload };
      if (typeof p.content === "string" && p.content.length <= 8192 && p.upload === undefined) return { ...baseOut, content: p.content };
      return null;
    }
    case "fs.mkdir":
    case "fs.delete": {
      const w = ws(); const path = relPath(p.path);
      return w && path && path === p.path ? { ws: w, path } : null;
    }
    case "fs.rename": {
      const w = ws(); const from = relPath(p.from); const to = relPath(p.to);
      return w && from && to && from === p.from && to === p.to && from !== to ? { ws: w, from, to } : null;
    }
    case "git.stash": {
      const w = ws();
      if (!w || !["push", "pop", "count", "list", "apply", "drop"].includes(p.action as string)) return null;
      const index = p.index === undefined ? undefined : int(p.index, 0, 99, 0);
      const message = p.message === undefined ? undefined : (typeof p.message === "string" && p.message.length <= 200 && !CTRL.test(p.message) ? p.message.trim() : null);
      if (index === null || message === null) return null;
      if ((p.action === "apply" || p.action === "drop") && index === undefined) return null; // a named stash is required for these
      return { ws: w, action: p.action, ...(index !== undefined ? { index } : {}), ...(message ? { message } : {}) };
    }
    case "git.grep": {
      const w = ws();
      if (!w || typeof p.q !== "string" || p.q.length < 2 || p.q.length > 100 || CTRL.test(p.q)) return null;
      return { ws: w, q: p.q };
    }
    case "fs.clipboard":
    case "fs.read":
    case "fs.raw": { // fs.raw returns an image file as base64 (image extensions only; enforced again by the daemon)
      const w = ws(); const path = relPath(p.path);
      if (!w || !path) return null;
      if (method === "fs.raw" && p.offset !== undefined) { // optional: read a big image piece by piece
        if (typeof p.offset !== "number" || !Number.isInteger(p.offset) || p.offset < 0 || p.offset > 1024 * 1024 * 1024) return null;
        return { ws: w, path, offset: p.offset };
      }
      return { ws: w, path };
    }
    case "agent.run": {
      const w = ws();
      if (!w || !["claude-code", "codex", "opencode", "antigravity"].includes(p.agent as string)) return null;
      // Prompt goes to the agent on stdin (never argv/shell). Newlines/tabs allowed, other control chars not.
      if (typeof p.prompt !== "string" || !p.prompt.trim() || p.prompt.length > 8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.prompt)) return null;
      if (p.model !== undefined && (typeof p.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(p.model))) return null;
      if (p.effort !== undefined && (typeof p.effort !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(p.effort))) return null;
      return { ws: w, agent: p.agent, prompt: p.prompt.trim(), ...(typeof p.model === "string" ? { model: p.model } : {}), ...(typeof p.effort === "string" ? { effort: p.effort } : {}) };
    }
    case "agent.poll": {
      if (typeof p.run !== "string" || !ID.test(p.run)) return null;
      const from = int(p.from, 0, 10_000_000, 0);
      return from === null ? null : { run: p.run, from };
    }
    case "agent.stop": return typeof p.run === "string" && ID.test(p.run) ? { run: p.run } : null;
    case "agent.list": return {};
    case "agent.status": return p.ws === undefined ? {} : typeof p.ws === "string" && ID.test(p.ws) ? { ws: p.ws } : null; // busy in this workspace, or (no ws) anywhere
    // ---- agent chat (threads of turns): see daemon/agentchat.ts ----
    case "chat.send": {
      const w = ws();
      const channel = w === CHANNEL_WS; // only a message in one that exists: it has no agent of its own to start, queue for or steer
      if (!w || (channel ? p.agent !== CHANNEL_AGENT || !p.thread || p.participate !== true || p.queue || p.steer || p.mentions !== undefined : !["claude-code", "codex", "opencode", "antigravity"].includes(p.agent as string))) return null;
      if (typeof p.prompt !== "string" || !p.prompt.trim() || p.prompt.length > 8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.prompt)) return null;
      if (p.model !== undefined && (typeof p.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(p.model))) return null;
      if (p.effort !== undefined && (typeof p.effort !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(p.effort))) return null;
      if (p.thread !== undefined && (typeof p.thread !== "string" || !HEX16.test(p.thread))) return null;
      if (p.mentor !== undefined && (p.mentor !== true || p.thread !== undefined)) return null;
      if (p.autoContinue !== undefined && (typeof p.autoContinue !== "boolean" || p.thread !== undefined)) return null;
      const ids = (v: unknown): string[] | null => v === undefined ? [] : Array.isArray(v) && v.length <= LIMITS.attachments && v.every((x) => typeof x === "string" && HEX16.test(x)) ? v as string[] : null;
      const images = ids(p.images), files = ids(p.files);
      if (!images || !files || images.length + files.length > LIMITS.attachments) return null;
      let mentions: string[] = [];
      if (p.mentions !== undefined) {
        if (!Array.isArray(p.mentions) || p.mentions.length > 20) return null;
        for (const m of p.mentions) { const r = relPath(typeof m === "string" ? m.replace(/^@/, "") : m); if (!r) return null; mentions.push(r); }
      }
      if (p.steer !== undefined && (typeof p.steer !== "boolean" || (p.steer && !p.thread))) return null; // steering needs the conversation it redirects
      if (p.queue !== undefined && (typeof p.queue !== "boolean" || (p.queue && (!p.thread || p.steer)))) return null; // queued behind the running reply of that conversation
      // personalities asked to answer in this conversation; `only`: the conversation's own agent stays out of it
      const tag = ids(p.tag);
      if (!tag || tag.length > MAX_TAGS || (tag.length > 0 && !p.thread) || (p.only !== undefined && (p.only !== true || !tag.length))) return null;
      // from the server's agent queue: the job to report back, where it came from, and an optional shared transcript (written to a file for the agent)
      if (p.job !== undefined && (typeof p.job !== "string" || !HEX16.test(p.job))) return null;
      if (p.origin !== undefined && p.origin !== "queue" && p.origin !== "handover") return null;
      if (p.context !== undefined && (typeof p.context !== "string" || !p.context.trim() || p.context.length > CAL_LIMITS.context || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.context))) return null;
      if (p.contextTitle !== undefined && (typeof p.contextTitle !== "string" || p.contextTitle.length > 120 || CTRL.test(p.contextTitle))) return null;
      if (p.participate !== undefined && (p.participate !== true || p.job || p.origin || p.context || p.steer)) return null;
      return { ws: w, agent: p.agent, prompt: p.prompt.trim(), ...(p.mentor ? { mentor: true } : {}), ...(p.autoContinue ? { autoContinue: true } : {}), ...(p.thread ? { thread: p.thread } : {}), ...(p.steer ? { steer: true } : {}), ...(p.queue ? { queue: true } : {}), ...(tag.length ? { tag } : {}), ...(p.only ? { only: true } : {}),
        ...(p.participate ? { participate: true } : {}),
        ...(p.job ? { job: p.job } : {}), ...(p.origin ? { origin: p.origin } : {}), ...(typeof p.context === "string" ? { context: p.context, contextTitle: typeof p.contextTitle === "string" ? p.contextTitle : "" } : {}), ...(typeof p.model === "string" ? { model: p.model } : {}), ...(typeof p.effort === "string" ? { effort: p.effort } : {}), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), ...(mentions.length ? { mentions } : {}) };
    }
    case "chat.file": {
      const most = Math.ceil(LIMITS.fileBytes / LIMITS.fileChunk), total = int(p.total, 1, most, 1), seq = int(p.seq, 0, most - 1, 0);
      if (typeof p.upload !== "string" || !HEX16.test(p.upload) || seq === null || total === null || seq >= total) return null;
      if (typeof p.name !== "string" || !p.name || p.name.length > 255) return null;
      if (typeof p.data !== "string" || p.data.length > Math.ceil(LIMITS.fileChunk / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) return null;
      return { upload: p.upload, name: p.name, seq, total, data: p.data };
    }
    case "chat.upload": {
      const seq = int(p.seq, 0, 199, 0), total = int(p.total, 1, 200, 1);
      if (typeof p.upload !== "string" || !HEX16.test(p.upload) || seq === null || total === null || seq >= total) return null;
      if (typeof p.data !== "string" || p.data.length < 1 || p.data.length > 12 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) return null;
      return { upload: p.upload, seq, total, data: p.data };
    }
    case "chat.learner": return {};
    case "persona.list": return typeof p.rev === "string" && /^[0-9a-z]{1,16}$/.test(p.rev) ? { rev: p.rev } : {};
    case "persona.settings": return p.settings && typeof p.settings === "object" ? { settings: cleanSettings(p.settings) } : null;
    case "persona.put": { const persona = cleanPersona(p.persona); return persona && { persona }; }
    case "persona.delete": return typeof p.id === "string" && HEX16.test(p.id) ? { id: p.id } : null;
    case "desk.list": return {};
    case "desk.start": case "desk.set": {
      if (typeof p.persona !== "string" || !HEX16.test(p.persona) || (p.agent === undefined ? method === "desk.start" || p.model !== undefined || p.effort !== undefined : !["claude-code", "codex", "opencode"].includes(p.agent as string))) return null;
      if (p.model !== undefined && (typeof p.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(p.model))) return null;
      if (p.effort !== undefined && (typeof p.effort !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(p.effort))) return null;
      if (p.speak !== undefined && (method === "desk.start" || ![0, 1, 2, 3].includes(p.speak as number))) return null;
      if (p.carry !== undefined && (method === "desk.set" || typeof p.carry !== "string" || p.carry.length > DESK.carry || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.carry))) return null;
      return { persona: p.persona, ...(p.agent ? { agent: p.agent } : {}), ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}), ...(p.speak !== undefined ? { speak: p.speak } : {}), ...(p.carry ? { carry: p.carry } : {}) };
    }
    case "desk.end": case "desk.stop": case "desk.compact": case "desk.restart": case "desk.carry": return typeof p.persona === "string" && HEX16.test(p.persona) ? { persona: p.persona } : null;
    case "desk.room": case "desk.room.leave": return typeof p.persona === "string" && HEX16.test(p.persona) ? { persona: p.persona } : null;
    case "desk.room.read": case "desk.room.delete": case "desk.room.put": { // a file in an agent's own folder
      const path = relPath(p.path), offset = p.offset === undefined ? 0 : p.offset;
      if (typeof p.persona !== "string" || !HEX16.test(p.persona) || !path || path.includes(":") || path.split("/").some((x) => x.startsWith("."))) return null;
      if (method === "desk.room.delete") return { persona: p.persona, path };
      if (!Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) > ROOM.bytes) return null;
      if (method === "desk.room.read") return { persona: p.persona, path, offset };
      if (typeof p.data !== "string" || p.data.length > ROOM.chunk / 3 * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data) || typeof p.last !== "boolean") return null;
      if (p.was !== undefined && !(typeof p.was === "number" && Number.isFinite(p.was) && p.was >= 0)) return null;
      return { persona: p.persona, path, offset, data: p.data, last: p.last, ...(p.was !== undefined ? { was: p.was } : {}) };
    }
    case "desk.drop": case "desk.cancelPlan": case "desk.cancel": return typeof p.persona === "string" && HEX16.test(p.persona) && typeof p.id === "string" && HEX16.test(p.id) ? { persona: p.persona, id: p.id } : null;
    case "chat.stopTurn": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.turn === "string" && /^[0-9a-f]{12}$/.test(p.turn) ? { thread: p.thread, turn: p.turn } : null;
    case "chat.react": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.turn === "string" && /^[0-9a-f]{12}$/.test(p.turn) && isEmote(p.mark) && (p.on === undefined || p.on === "ask") && typeof p.set === "boolean" ? { thread: p.thread, turn: p.turn, mark: p.mark, ...(p.on ? { on: p.on } : {}), set: p.set } : null;
    case "chat.agentReads": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.persona === "string" && HEX16.test(p.persona) && typeof p.on === "boolean" ? { thread: p.thread, persona: p.persona, on: p.on } : null;
    case "channel.create": case "channel.set": {
      const agents = p.agents === undefined ? [] : Array.isArray(p.agents) && p.agents.length <= CHANNEL.members && p.agents.every((x) => typeof x === "string" && HEX16.test(x)) ? [...new Set(p.agents as string[])] : null;
      if (!agents || (p.topic !== undefined && (typeof p.topic !== "string" || p.topic.length > CHANNEL.topic || CTRL.test(p.topic)))) return null;
      const workspaces: ChannelWorkspace[] = [];
      if (p.workspaces !== undefined) {
        if (!Array.isArray(p.workspaces) || p.workspaces.length > CHANNEL.workspaces) return null;
        const label = (x: unknown, max: number): x is string => typeof x === "string" && !!x.trim() && x.length <= max && !CTRL.test(x);
        for (const w of p.workspaces) {
          if (!isObj(w) || typeof w.dev !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(w.dev) || typeof w.ws !== "string" || !ID.test(w.ws)
            || !label(w.device, 100) || !label(w.name, 128) || (w.role !== undefined && !label(w.role, CHANNEL.role)) || w.direct !== undefined && w.direct !== true || w.pr !== undefined && w.pr !== true
            || workspaces.some((x) => x.dev === w.dev && x.ws === w.ws)) return null;
          workspaces.push({ dev: w.dev, ws: w.ws, device: w.device.trim(), name: w.name.trim(), ...(typeof w.role === "string" ? { role: w.role.trim() } : {}), ...(w.direct ? { direct: true as const } : w.pr ? { pr: true as const } : {}) });
        }
      }
      const rules = p.rules === undefined ? undefined : flowRules(p.rules);
      if (rules === null) return null;
      if (p.lead !== undefined && p.lead !== "" && !(typeof p.lead === "string" && HEX16.test(p.lead))) return null; // "": nobody
      const more = { agents, ...(p.lead !== undefined ? { lead: p.lead } : {}), ...(rules ? { rules } : {}), ...(p.workspaces !== undefined ? { workspaces } : {}), ...(typeof p.topic === "string" ? { topic: p.topic.trim() } : {}) };
      if (method === "channel.set") return typeof p.thread === "string" && HEX16.test(p.thread) ? { thread: p.thread, ...more } : null;
      return typeof p.name === "string" && p.name.length <= 80 && channelName(p.name) ? { name: channelName(p.name), ...more } : null;
    }
    case "channel.flow": {
      const input = flowInput(p.input);
      return input && typeof p.thread === "string" && HEX16.test(p.thread) ? { thread: p.thread, input } : null;
    }
    case "channel.history": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.id === "string" && /^[1-9]\d{0,8}$/.test(p.id) ? { thread: p.thread, id: p.id } : null;
    case "channel.poll": {
      const { thread, ...rest } = p, change = pollChange(rest);
      return change && typeof thread === "string" && HEX16.test(thread) ? { thread, ...change } : null;
    }
    case "channel.card": {
      const card = p.id === undefined ? "" : typeof p.id === "string" && /^[1-9]\d{0,8}$/.test(p.id) ? p.id : null;
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || card === null) return null;
      if (p.remove !== undefined) return p.remove === true && card ? { thread: p.thread, id: card, remove: true } : null;
      const ids = (x: unknown) => x === undefined ? [] : Array.isArray(x) && x.length <= CARD.files && x.every((y) => typeof y === "string" && HEX16.test(y)) ? [...new Set(x as string[])] : null, add = ids(p.add), drop = ids(p.drop);
      if (!add || !drop) return null; // add: files sent with chat.file; drop: files of the card
      if (p.title === undefined ? !card : typeof p.title !== "string" || !p.title.trim() || p.title.length > CARD.title || CTRL.test(p.title)) return null;
      if (p.note !== undefined && (typeof p.note !== "string" || p.note.length > CARD.note || /[\x00-\x08\x0b-\x1f\x7f]/.test(p.note))) return null;
      if (p.state !== undefined && !isCardState(p.state) || p.priority !== undefined && p.priority !== null && !isPriority(p.priority)) return null;
      if (p.after !== undefined && !(Array.isArray(p.after) && p.after.length <= CARD.after && p.after.every((x) => typeof x === "string" && /^[1-9]\d{0,8}$/.test(x)))) return null; // the cards it waits for
      if (p.who !== undefined && p.who !== "" && p.who !== YOU && !(typeof p.who === "string" && HEX16.test(p.who))) return null;
      return { thread: p.thread, ...(card ? { id: card } : {}), ...(p.title === undefined ? {} : { title: p.title }), ...(p.note === undefined ? {} : { note: p.note }), ...(p.state === undefined ? {} : { state: p.state }), ...(p.priority === undefined ? {} : { priority: p.priority }), ...(p.who === undefined ? {} : { who: p.who }), ...(p.after === undefined ? {} : { after: p.after }), ...(add.length ? { add } : {}), ...(drop.length ? { drop } : {}) };
    }
    case "chat.agentsOut": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.out === "boolean" ? { thread: p.thread, out: p.out } : null;
    case "persona.vote":
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || ![1, 0, -1].includes(p.vote as number)) return null;
      if (p.turn !== undefined && (typeof p.turn !== "string" || !/^[0-9a-f]{12,16}$/.test(p.turn))) return null;
      if (p.how !== undefined && p.how !== "tone" && p.how !== "switch") return null;
      return { thread: p.thread, vote: p.vote, ...(p.turn ? { turn: p.turn } : {}), ...(p.how ? { how: p.how } : {}) };
    case "persona.scout": return typeof p.wish === "string" && p.wish.trim() && p.wish.length <= PERSONA.seed && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.wish)
      && (p.agent === undefined ? p.model === undefined : ["claude-code", "codex", "opencode", "antigravity"].includes(p.agent as string))
      && (p.model === undefined || (typeof p.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(p.model)))
      ? { wish: p.wish.trim(), ...(p.agent ? { agent: p.agent } : {}), ...(p.model ? { model: p.model } : {}) } : null;
    case "persona.develop": return typeof p.id === "string" && HEX16.test(p.id) && (p.how === "deepen" || p.how === "portrait") ? { id: p.id, how: p.how } : null;
    case "chat.journal": {
      const from = int(p.from, 0, 1e6, 0), limit = int(p.limit, 1, 100, 25);
      if (from === null || limit === null) return null;
      if (p.thread !== undefined && (typeof p.thread !== "string" || !HEX16.test(p.thread))) return null;
      if (p.kind !== undefined && !["work", "behaviour", "question"].includes(p.kind as string)) return null;
      if (p.find !== undefined && (typeof p.find !== "string" || p.find.length > 100 || CTRL.test(p.find))) return null;
      if (p.ws !== undefined && (!Array.isArray(p.ws) || p.ws.length > 100 || !p.ws.every((x) => typeof x === "string" && x.length > 0 && x.length <= 100 && !CTRL.test(x)))) return null;
      return { from, limit, ...(p.thread ? { thread: p.thread } : {}), ...(p.kind ? { kind: p.kind } : {}), ...(p.find ? { find: p.find } : {}), ...(p.ws ? { ws: p.ws } : {}) };
    }
    case "chat.threads": { if (p.worker !== undefined) return typeof p.worker === "string" && HEX16.test(p.worker) ? { worker: p.worker } : null; if (p.ws === undefined) return {}; const w = ws(); return w ? { ws: w } : null; }
    case "chat.thread": {
      const rev = int(p.rev, 0, 1e9, 0);
      return typeof p.thread === "string" && HEX16.test(p.thread) && rev !== null ? { thread: p.thread, rev } : null;
    }
    case "chat.tree": {
      if (typeof p.thread !== "string" || !HEX16.test(p.thread)) return null;
      if (p.q === undefined) return { thread: p.thread };
      return typeof p.q === "string" && p.q.length <= 100 && !/[\x00-\x1f\x7f]/.test(p.q) ? { thread: p.thread, q: p.q } : null;
    }
    case "chat.move": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.turn === "string" && /^[0-9a-f]{12}$/.test(p.turn) && (p.to === undefined || typeof p.to === "string" && HEX16.test(p.to)) ? { thread: p.thread, turn: p.turn, ...(p.to ? { to: p.to } : {}) } : null;
    case "chat.unshare": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.note === "string" && HEX16.test(p.note) ? { thread: p.thread, note: p.note } : null;
    case "chat.mentor": return typeof p.thread === "string" && HEX16.test(p.thread) && p.enabled === true ? { thread: p.thread, enabled: true } : null;
    case "chat.mentorProfile": {
      if (typeof p.thread !== "string" || !HEX16.test(p.thread)) return null;
      const valid = (s: unknown): s is string => typeof s === "string" && s.length <= 500 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(s);
      if (!valid(p.goal) || !valid(p.preferences) || !valid(p.reflection)) return null;
      return { thread: p.thread, goal: p.goal.trim(), preferences: p.preferences.trim(), reflection: p.reflection.trim() };
    }
    case "chat.autoContinue": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.enabled === "boolean" ? { thread: p.thread, enabled: p.enabled } : null;
    case "chat.resolve": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.resolved === "boolean" ? { thread: p.thread, resolved: p.resolved } : null;
    case "chat.rename": {
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || typeof p.title !== "string") return null;
      const title = p.title.trim();
      return title && title.length <= 80 && !/[\x00-\x1f\x7f]/.test(title) ? { thread: p.thread, title } : null;
    }
    case "chat.image": return typeof p.id === "string" && HEX16.test(p.id) ? { id: p.id } : null;
    case "chat.media": {
      if (typeof p.id !== "string" || !HEX16.test(p.id)) return null;
      if (p.offset !== undefined) {
        if (typeof p.offset !== "number" || !Number.isInteger(p.offset) || p.offset < 0 || p.offset > 1024 * 1024 * 1024) return null;
        return { id: p.id, offset: p.offset };
      }
      return { id: p.id };
    }
    // ---- sharing and moving conversations (shared/calendar.ts): a transcript for context, the full history for a handover ----
    case "chat.transcript": {
      const max = int(p.max, 1000, CAL_LIMITS.context, CAL_LIMITS.context);
      return typeof p.thread === "string" && HEX16.test(p.thread) && max !== null ? { thread: p.thread, max } : null;
    }
    case "chat.export": // fork: a running conversation is copied as far as its finished replies
      if (p.fork !== undefined && typeof p.fork !== "boolean") return null;
      return typeof p.thread === "string" && HEX16.test(p.thread) ? { thread: p.thread, ...(p.fork ? { fork: true } : {}) } : null;
    case "chat.import.chunk": {
      const seq = int(p.seq, 0, 99, 0), total = int(p.total, 1, 100, 1);
      if (typeof p.upload !== "string" || !HEX16.test(p.upload) || seq === null || total === null || seq >= total) return null;
      if (typeof p.data !== "string" || p.data.length < 1 || p.data.length > CAL_LIMITS.chunk || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) return null;
      return { upload: p.upload, seq, total, data: p.data };
    }
    case "chat.import": {
      const w = ws();
      if (!w || typeof p.upload !== "string" || !HEX16.test(p.upload) || !(AGENT_IDS as readonly string[]).includes(p.agent as string)) return null;
      if (p.model !== undefined && (typeof p.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(p.model))) return null;
      if (p.effort !== undefined && (typeof p.effort !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(p.effort))) return null;
      const from = isObj(p.from) ? p.from : null;
      const short = (v: unknown, n: number) => typeof v === "string" && v.length <= n && !CTRL.test(v);
      if (!from || !short(from.agent, 40) || !short(from.device, 64) || !short(from.workspace, 128) || !short(from.title, 80)) return null;
      if (from.fork !== undefined && typeof from.fork !== "boolean") return null;
      return { ws: w, upload: p.upload, agent: p.agent, ...(typeof p.model === "string" ? { model: p.model } : {}), ...(typeof p.effort === "string" ? { effort: p.effort } : {}),
        from: { agent: from.agent, device: from.device, workspace: from.workspace, title: from.title, ...(from.fork ? { fork: true } : {}) } };
    }
    case "chat.native.list": case "chat.native.import": {
      const w = ws();
      if (!w || (p.agent !== "claude-code")) return null;
      if (method === "chat.native.list") return { ws: w, agent: p.agent };
      return typeof p.session === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p.session) ? { ws: w, agent: p.agent, session: p.session } : null;
    }
    case "chat.handedover": {
      const to = isObj(p.to) ? p.to : null;
      const short = (v: unknown, n: number) => typeof v === "string" && v.length > 0 && v.length <= n && !CTRL.test(v);
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || !to || !short(to.dev, 64) || !ID.test(to.dev as string) || !short(to.device, 64) || !short(to.ws, 64) || !ID.test(to.ws as string)
        || typeof to.thread !== "string" || !HEX16.test(to.thread) || !(AGENT_IDS as readonly string[]).includes(to.agent as string) || (p.remove !== undefined && typeof p.remove !== "boolean")) return null;
      return { thread: p.thread, to: { dev: to.dev, device: to.device, ws: to.ws, thread: to.thread, agent: to.agent }, remove: p.remove === true };
    }
    case "chat.queue.send":
    case "chat.queue.remove": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.id === "string" && HEX16.test(p.id) ? { thread: p.thread, id: p.id } : null;
    case "chat.queue.edit": {
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || typeof p.id !== "string" || !HEX16.test(p.id)) return null;
      if (typeof p.prompt !== "string" || !p.prompt.trim() || p.prompt.length > 8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.prompt)) return null;
      return { thread: p.thread, id: p.id, prompt: p.prompt };
    }
    case "chat.pins": {
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || !Array.isArray(p.pins) || p.pins.length > 20) return null;
      const pins: string[] = [];
      for (const x of p.pins) { const r = relPath(x); if (!r) return null; pins.push(r); }
      return { thread: p.thread, pins };
    }
    case "chat.branch": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.turn === "string" && /^[0-9a-f]{12}$/.test(p.turn) && (p.on === undefined || p.on === "ask") ? { thread: p.thread, turn: p.turn, ...(p.on === "ask" ? { on: "ask" } : {}) } : null;
    case "chat.undo": return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.turn === "string" && /^[0-9a-f]{12}$/.test(p.turn) ? { thread: p.thread, turn: p.turn } : null;
    case "chat.queue.move":
      return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.id === "string" && HEX16.test(p.id) && Number.isInteger(p.to) && (p.to as number) >= 0 && (p.to as number) < 100
        ? { thread: p.thread, id: p.id, to: p.to as number } : null;
    case "chat.stop":
    case "chat.compact":
    case "chat.delete": return typeof p.thread === "string" && HEX16.test(p.thread) ? { thread: p.thread } : null;
    case "continuous.list": { const w = ws(); return w ? { ws: w } : null; }
    case "continuous.patch": {
      return typeof p.task === "string" && HEX16.test(p.task) && typeof p.proposal === "string" && HEX16.test(p.proposal)
        ? { task: p.task, proposal: p.proposal } : null;
    }
    case "continuous.attachment": {
      const revision = int(p.revision, 1, 20, 0);
      return typeof p.task === "string" && HEX16.test(p.task) && typeof p.proposal === "string" && HEX16.test(p.proposal)
        && typeof p.attachment === "string" && HEX16.test(p.attachment) && revision !== null && revision >= 1
        ? { task: p.task, proposal: p.proposal, revision, attachment: p.attachment } : null;
    }
    case "continuous.patch.file": {
      const file = relPath(p.file);
      if (typeof p.task !== "string" || !HEX16.test(p.task) || typeof p.proposal !== "string" || !HEX16.test(p.proposal) || !file || file !== p.file) return null;
      if (p.side !== undefined && p.side !== "after" && p.side !== "before") return null;
      return { task: p.task, proposal: p.proposal, file, ...(p.side ? { side: p.side } : {}) };
    }
    case "continuous.edit.upload": {
      const seq = int(p.seq, 0, 239, 0), total = int(p.total, 1, 240, 1);
      if (typeof p.upload !== "string" || !HEX16.test(p.upload) || seq === null || total === null || seq >= total) return null;
      if (typeof p.data !== "string" || p.data.length > 12 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) return null;
      return { upload: p.upload, seq, total, data: p.data };
    }
    case "continuous.patch.edit": {
      const revision = int(p.revision, 1, 20, 0);
      if (typeof p.task !== "string" || !HEX16.test(p.task) || typeof p.proposal !== "string" || !HEX16.test(p.proposal) || revision === null || revision < 1) return null;
      if (p.hunks !== undefined) {
        if (!Array.isArray(p.hunks) || p.hunks.length < 1 || p.hunks.length > 500 || p.file !== undefined || p.revert !== undefined || p.upload !== undefined) return null;
        const hunks: { file: string; hunk: number }[] = [], seen = new Set<string>();
        for (const row of p.hunks) {
          if (!isObj(row)) return null;
          const file = relPath(row.file), hunk = row.hunk;
          if (!file || file !== row.file || typeof hunk !== "number" || !Number.isInteger(hunk) || hunk < 0 || hunk > 9999) return null;
          const key = `${file}\0${hunk}`;
          if (seen.has(key)) return null;
          seen.add(key); hunks.push({ file, hunk });
        }
        return { task: p.task, proposal: p.proposal, revision, hunks };
      }
      const file = relPath(p.file);
      if (!file || file !== p.file) return null;
      if (p.revert === true && p.upload === undefined) return { task: p.task, proposal: p.proposal, file, revision, revert: true };
      if (p.revert === undefined && typeof p.upload === "string" && HEX16.test(p.upload)) return { task: p.task, proposal: p.proposal, file, revision, upload: p.upload };
      return null;
    }
    case "continuous.review.comment": {
      const revision = int(p.revision, 1, 20, 0), line = int(p.line, 1, 1_000_000, 0), file = relPath(p.file);
      if (typeof p.task !== "string" || !HEX16.test(p.task) || typeof p.proposal !== "string" || !HEX16.test(p.proposal)
        || revision === null || revision < 1 || line === null || line < 1 || !file
        || (p.side !== "before" && p.side !== "after") || typeof p.text !== "string") return null;
      const text = p.text.trim();
      return text && text.length <= 2000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)
        ? { task: p.task, proposal: p.proposal, revision, file, line, side: p.side, text } : null;
    }
    case "continuous.review.attach": {
      const revision = int(p.revision, 1, 20, 0);
      if (typeof p.task !== "string" || !HEX16.test(p.task) || typeof p.proposal !== "string" || !HEX16.test(p.proposal)
        || revision === null || revision < 1 || typeof p.upload !== "string" || !HEX16.test(p.upload)
        || typeof p.name !== "string" || !p.name.trim() || p.name.length > 100 || /[\x00-\x1f\x7f]/.test(p.name)) return null;
      return { task: p.task, proposal: p.proposal, revision, upload: p.upload, name: p.name.trim() };
    }
    case "continuous.proposal.delete": {
      return typeof p.task === "string" && HEX16.test(p.task) && typeof p.proposal === "string" && HEX16.test(p.proposal)
        ? { task: p.task, proposal: p.proposal } : null;
    }
    case "continuous.start": { const w = ws(); return w && typeof p.upload === "string" && HEX16.test(p.upload) ? { ws: w, upload: p.upload } : null; }
    case "continuous.upload": {
      const seq = int(p.seq, 0, 199, 0), total = int(p.total, 1, 200, 1);
      if (typeof p.upload !== "string" || !HEX16.test(p.upload) || seq === null || total === null || seq >= total) return null;
      if (typeof p.data !== "string" || p.data.length < 1 || p.data.length > 12 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) return null;
      return { upload: p.upload, seq, total, data: p.data };
    }
    case "continuous.pause":
    case "continuous.resume":
    case "continuous.stop":
    case "continuous.delete":
      return typeof p.task === "string" && HEX16.test(p.task) ? { task: p.task } : null;
    case "continuous.rework": {
      if (typeof p.task !== "string" || !HEX16.test(p.task) || typeof p.proposal !== "string" || !HEX16.test(p.proposal)) return null;
      if (typeof p.comment !== "string" || p.comment.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.comment)) return null;
      return { task: p.task, proposal: p.proposal, comment: p.comment.trim() };
    }
    case "continuous.approve": {
      const branch = refName(p.branch);
      return typeof p.task === "string" && HEX16.test(p.task) && typeof p.proposal === "string" && HEX16.test(p.proposal) && branch
        ? { task: p.task, proposal: p.proposal, branch } : null;
    }
    case "continuous.publish": {
      const remote = p.remote === undefined ? undefined : refName(p.remote);
      return typeof p.task === "string" && HEX16.test(p.task) && typeof p.proposal === "string" && HEX16.test(p.proposal) && remote !== null
        ? { task: p.task, proposal: p.proposal, ...(remote ? { remote } : {}) } : null;
    }
    case "continuous.reject": {
      if (typeof p.task !== "string" || !HEX16.test(p.task) || typeof p.proposal !== "string" || !HEX16.test(p.proposal)) return null;
      if (p.comment !== undefined && (typeof p.comment !== "string" || p.comment.length > 1000 || /[\x00-\x1f\x7f]/.test(p.comment))) return null;
      return { task: p.task, proposal: p.proposal, ...(typeof p.comment === "string" && p.comment.trim() ? { comment: p.comment.trim() } : {}) };
    }
    // ---- the agent bridge: tools, skills, schedules, answers (shared/bridge.ts, daemon/bridge.ts) ----
    case "tools.list": return {};
    case "tools.save": { const t = validateToolInput(p); return t ? (t as RpcParams) : null; }
    case "tools.delete":
      return typeof p.id === "string" && HEX16.test(p.id) ? { id: p.id } : null;
    case "tools.run": {
      const w = ws();
      if (!w || typeof p.id !== "string" || !HEX16.test(p.id)) return null;
      const input = p.input === undefined ? {} : p.input;
      if (!isObj(input) || JSON.stringify(input).length > 16_000) return null;
      return { ws: w, id: p.id, input };
    }
    case "chat.widget": return validWidgetEvent(p);
    case "chat.answer": { // a plain answer (at most BRIDGE_LIMITS.answer, checked on the device) or a form, plan or review as JSON
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || typeof p.ask !== "string" || !HEX16.test(p.ask) || typeof p.answer !== "string") return null;
      const answer = p.answer.trim();
      return answer && answer.length <= ASK_LIMITS.answer && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(answer) ? { thread: p.thread, ask: p.ask, answer } : null;
    }
    case "chat.secret": { // the value is checked again on the device; it is never logged (PRIVATE_CONTENT)
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || typeof p.ask !== "string" || !HEX16.test(p.ask)) return null;
      const value = validSecretValue(p.value);
      return value ? { thread: p.thread, ask: p.ask, value } : null;
    }
    case "chat.process.stop":
    case "chat.wait.cancel":
    case "chat.checkpoint.restore":
      return typeof p.thread === "string" && HEX16.test(p.thread) && typeof p.id === "string" && HEX16.test(p.id) ? { thread: p.thread, id: p.id } : null;
    case "chat.process.logs": {
      if (typeof p.thread !== "string" || !HEX16.test(p.thread) || typeof p.id !== "string" || !HEX16.test(p.id)) return null;
      const tail = int(p.tail, 1, 1000, 200);
      if (p.wait === undefined) return tail === null ? null : { thread: p.thread, id: p.id, tail };
      // following it live: answered as soon as there is something after (`after`, `rev`), or after `wait` ms (well within the request's timeout)
      const after = int(p.after, 0, 1e9, 0), rev = int(p.rev, -1, 1e12, -1), wait = int(p.wait, 0, 15_000, 0);
      return tail === null || after === null || rev === null || wait === null ? null : { thread: p.thread, id: p.id, tail, after, rev, wait };
    }
    case "workspace.notes.list": { const w = ws(); return w ? { ws: w } : null; }
    case "notes.query": return validNotesQuery(p);
    case "remote.p2p": return validDataChannelSdp(p.sdp) ? { sdp: p.sdp } : null;
    case "remote.fs": {
      const wsName = typeof p.ws === "string" && p.ws.trim() && p.ws.length <= 100 && !CTRL.test(p.ws) ? p.ws.trim() : null;
      if (!wsName) return null;
      if (p.op === "tree") {
        const path = relPath(p.path ?? "", true);
        return path === null ? null : { op: "tree", ws: wsName, path };
      }
      if (p.op === "find") {
        const q = typeof p.q === "string" && p.q.trim() && p.q.length <= 120 && !CTRL.test(p.q) ? p.q.trim() : null;
        if (!q || (p.dirs !== undefined && typeof p.dirs !== "boolean")) return null;
        return { op: "find", ws: wsName, q, ...(p.dirs !== undefined ? { dirs: p.dirs } : {}) };
      }
      if (p.op === "read") {
        const path = relPath(p.path);
        const from = int(p.from, 1, 1_000_000, 1);
        const lines = int(p.lines, 1, 500, 200);
        return path && from !== null && lines !== null ? { op: "read", ws: wsName, path, from, lines } : null;
      }
      if (p.op === "chunk") {
        const path = relPath(p.path);
        const offset = int(p.offset, 0, 100 * 1024 * 1024, 0);
        return path && offset !== null ? { op: "chunk", ws: wsName, path, offset } : null;
      }
      return null;
    }
    case "workspace.storage": { const w = ws(); return w ? { ws: w } : null; }
    case "workspace.git.maintain": { const w = ws(); return w && (p.action === "prune" || p.action === "gc") ? { ws: w, action: p.action } : null; }
    case "workspace.worktree.delete": {
      const w = ws();
      return w && typeof p.task === "string" && HEX16.test(p.task) && typeof p.token === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(p.token)
        ? { ws: w, task: p.task, token: p.token } : null;
    }
    case "workspace.notes.save": {
      const w = ws();
      const id = p.id === undefined ? undefined : typeof p.id === "string" && HEX16.test(p.id) ? p.id : null;
      if (!w || id === null || typeof p.title !== "string" || !p.title.trim() || p.title.length > 100 || /[\x00-\x1f\x7f]/.test(p.title)) return null;
      if (typeof p.content !== "string" || !p.content.trim() || p.content.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.content)) return null;
      return { ws: w, ...(id ? { id } : {}), title: p.title.trim(), content: p.content.trim() };
    }
    case "workspace.notes.delete":
      return typeof p.ws === "string" && ID.test(p.ws) && typeof p.id === "string" && HEX16.test(p.id) ? { ws: p.ws, id: p.id } : null;
    case "e2e.open": {
      const x = p as { client?: unknown; revoked?: unknown; inbox?: unknown; pqRoot?: unknown };
      return isPqOffer(p) ? { mlkemPk: p.mlkemPk, x25519Pk: p.x25519Pk, nonce: p.nonce, ...(isClientProof(x.client) ? { client: x.client } : {}), ...(isRevocations(x.revoked) ? { revoked: x.revoked } : {}), ...(isInboxRecordShape(x.inbox) ? { inbox: x.inbox } : {}), ...(isPqRootShape(x.pqRoot) ? { pqRoot: x.pqRoot } : {}) } : null;
    }
    // ---- this device's calendar and agent queue (daemon/schedule.ts) ----
    case "schedule.list": return {};
    case "schedule.save": {
      const ev = validateEventInput({ ...p, target: { ...(isObj(p.target) ? p.target : {}), dev: "self" } });
      if (!ev) return null;
      if (p.id !== undefined && (typeof p.id !== "string" || !HEX16.test(p.id))) return null;
      let context: { dev: string; thread: string; title: string; text: string } | undefined;
      if (p.context !== undefined) {
        const c = isObj(p.context) ? p.context : null;
        if (!c || typeof c.dev !== "string" || !ID.test(c.dev) || typeof c.thread !== "string" || !HEX16.test(c.thread) || typeof c.title !== "string" || c.title.length > 120 || CTRL.test(c.title)
          || typeof c.text !== "string" || !c.text || c.text.length > CAL_LIMITS.context || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(c.text)) return null;
        context = { dev: c.dev, thread: c.thread, title: c.title, text: c.text };
      }
      const { dev: _d, ...target } = ev.target;
      return { ...(p.id ? { id: p.id } : {}), title: ev.title, notes: ev.notes, prompt: ev.prompt, target, at: ev.at, ...(ev.every ? { every: ev.every } : {}), enabled: ev.enabled, ...(context ? { context } : {}) };
    }
    case "schedule.delete": return typeof p.id === "string" && HEX16.test(p.id) ? { id: p.id } : null;
    case "schedule.job": return typeof p.id === "string" && HEX16.test(p.id) && (p.action === "cancel" || p.action === "retry" || p.action === "top") ? { id: p.id, action: p.action } : null;
    case "schedule.enqueue": { // a handover's briefing, or "run now"
      const target = validTarget({ ...(isObj(p.target) ? p.target : {}), dev: "self" });
      if (!target || (p.kind !== "task" && p.kind !== "handover") || typeof p.prompt !== "string" || !p.prompt.trim() || p.prompt.length > CAL_LIMITS.prompt || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.prompt)) return null;
      if (typeof p.title !== "string" || p.title.length > 120 || CTRL.test(p.title)) return null;
      const { dev: _d, ...t } = target;
      return { kind: p.kind, title: p.title, prompt: p.prompt.trim(), target: t, ...(p.priority === 10 ? { priority: 10 } : {}) };
    }
    // ---- the account key (shared/account.ts): only from a dashboard's direct channel ----
    case "account.status": return p.challenge === undefined ? {} : typeof p.challenge === "string" && /^04[0-9a-f]{128}$/.test(p.challenge) ? { challenge: p.challenge } : null;
    case "desktop.start": // remote desktop's WebRTC setup, only over a dashboard's direct channel
      return typeof p.session === "string" && validDesktopSession(p.session) && typeof p.monitor === "string" && p.monitor.length > 0 && p.monitor.length <= 128 && validDesktopSdp(p.sdp)
        ? { session: p.session, monitor: p.monitor, sdp: p.sdp } : null;
    case "desktop.stop": return typeof p.session === "string" && validDesktopSession(p.session) ? { session: p.session } : null;
    case "account.pin": return isAccountCred(p.cred) && (p.revoked === undefined || isRevocations(p.revoked)) && (p.inbox === undefined || isInboxRecordShape(p.inbox)) && (p.pqRoot === undefined || isPqRootShape(p.pqRoot)) && (p.meet === undefined || !!parseMeet(p.meet))
      ? { cred: p.cred, ...(p.revoked ? { revoked: p.revoked } : {}), ...(p.inbox ? { inbox: p.inbox } : {}), ...(p.pqRoot ? { pqRoot: p.pqRoot } : {}), ...(p.meet ? { meet: parseMeet(p.meet), alone: p.alone === true } : {}) } : null; // `meet`: how the account's devices are found; `alone`: this is the first of them
    case "account.record": { // the credentials a browser has, by the start of their signature; and some this device asked for
      const add = p.add;
      if (!Array.isArray(p.have) || p.have.length > 600 || !p.have.every((x) => typeof x === "string" && /^[0-9a-f]{24}p?$/.test(x)) || !Number.isSafeInteger(p.seq) || Number(p.seq) < 0
        || (add !== undefined && (!Array.isArray(add) || add.length > 50 || !add.every(isAccountCred)))
        || !Number.isSafeInteger(p.copyAt) || Number(p.copyAt) < 0 || (p.copy !== undefined && !isRecoveryCopy(p.copy))) return null;
      return { have: p.have, seq: p.seq, copyAt: p.copyAt, ...(p.copy ? { copy: p.copy } : {}), ...(add ? { add } : {}) }; // `copyAt`: when its recovery copy was made, 0 for none
    }
    case "account.revoke": return isRevocations(p.revoked) ? { revoked: p.revoked } : null;
    case "e2e.rpc": return isPqEnvelope(p, 128 * 1024) ? { sid: p.sid, seq: p.seq, iv: p.iv, ct: p.ct } : null;
    case "rtc.open": { // the tab's direct channel (shared/rtcrpc.ts); only ever accepted inside an authenticated E2E session
      const ice = validIceServers(p.ice), relay = typeof p.relay === "string" && RELAY_ID.test(p.relay) && p.sdp === undefined ? p.relay : undefined; // `relay`: through the server instead (shared/relay.ts)
      if ((!relay && !validDataChannelSdp(p.sdp)) || !isPqOffer(p.offer) || typeof p.client !== "string" || !RTC_ID.test(p.client) || !ice) return null;
      if (p.wire !== undefined && (!Number.isSafeInteger(p.wire) || (p.wire as number) < 1 || (p.wire as number) > 99)) return null;
      // `wire`: the newest channel format the tab speaks (shared/rtcrpc.ts); absent from older tabs
      return { ...(relay ? { relay } : { sdp: p.sdp }), offer: { mlkemPk: p.offer.mlkemPk, x25519Pk: p.offer.x25519Pk, nonce: p.offer.nonce }, client: p.client, ice, ...(p.wire !== undefined ? { wire: p.wire as number } : {}) };
    }
    case "chat.lists": return {};
    case "usage.history": return typeof p.tz === "number" && Number.isInteger(p.tz) && Math.abs(p.tz) <= 900 ? { tz: p.tz } : null;
    case "mesh.signal": { // a tab reaching another of the devices through this one: the two sealed setup requests the server would relay
      const params = p.method === "e2e.open" || p.method === "e2e.rpc" ? validateRpc(p.method, p.params) : null;
      return params && typeof p.to === "string" && ID.test(p.to) ? { to: p.to, method: p.method, params } : null;
    }
    case "daemon.uninstall": return {};
    case "daemon.updateRequest": return {}; // the `doroko update` that waits in a terminal there
    case "daemon.update": {
      if (p.force !== undefined && typeof p.force !== "boolean") return null;
      if (p.approval !== undefined && !isUpdateApproval(p.approval)) return null;
      if (p.cliRequest !== undefined && !isCliRequest(p.cliRequest)) return null;
      return { force: p.force === true, ...(p.cliRequest !== undefined ? { cliRequest: p.cliRequest } : {}), ...(p.approval !== undefined ? { approval: cleanApproval(p.approval as UpdateApproval) } : {}) };
    }
    default:
      return null;
  }
}

export type RpcResponse = { ok: true; result: unknown } | { ok: false; error: string };
