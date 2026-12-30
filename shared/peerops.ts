/**
 * What one of the person's devices may ask another over the end-to-end encrypted peer channel (daemon/peer.ts). The server relays only
 * ciphertext, so it cannot check any of this: the RECEIVING device validates every request itself, after decrypting it.
 */
import { workspaceJob, type WorkspaceJob } from "./channelflow.ts";
import { ASK_LIMITS } from "./asks.ts";
import { AGENT_IDS, CAL_LIMITS } from "./calendar.ts";
import { relPath, validNotesQuery, validateRpc } from "./rpc.ts";
import { validDataChannelSdp } from "./protocol.ts";
import { HANDED, type Handed } from "./desk.ts";
import { validWidgetEvent } from "./widget.ts";
import { validIceServers, type RtcIceServer } from "./rtcrpc.ts";

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const CTRL_NOT_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // a script may hold newlines and tabs; nothing else odd

/** What another device says is attached in a chat of its own. Anything odd is left out. */
export function validHanded(v: unknown): Handed[] {
  if (!Array.isArray(v)) return [];
  return v.slice(-HANDED).flatMap((x): Handed[] => {
    if (!x || typeof x !== "object") return [];
    const { id, name, mime, size, file, now } = x as Record<string, unknown>;
    if (typeof id !== "string" || !HEX16.test(id) || typeof name !== "string" || !name || name.length > 200 || /[\x00-\x1f\x7f/\\]/.test(name)) return [];
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return [];
    if (file !== true && !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime as string)) return [];
    return [{ id, name, size, mime: file === true ? "application/octet-stream" : mime as string, ...(file === true ? { file } : {}), ...(now === true ? { now } : {}) }];
  });
}

export const PEER_LIMITS = { command: 1200, message: 4000, timeoutMax: 120, timeoutDefault: 30 } as const;

export type ShellOp = { op: "shell"; command: string; timeout: number; shell?: string; ws?: string; dry?: boolean };
export type SendOp = { op: "send"; message: string; thread?: string; ws?: string; agent?: string; model?: string; effort?: string; dry?: boolean };
/**
 * Reads another of the person's devices answers for an agent here (the person approved it on THIS device): its workspaces, its conversations
 * (list, or one as a transcript), its notes, a workspace file operation, or the WebRTC setup of a direct file channel. Over this channel the
 * server only relays ciphertext; it used to carry these itself.
 */
/** The agent behind a read: one of the person's (its id), or the main agent of a chat on the asking device ("agent:" and that chat's id). */
export type ReaderRef = { id: string; name: string; agent?: string };
const validReader = (v: unknown): ReaderRef | undefined => {
  const r = v as Partial<ReaderRef> | null | undefined;
  if (!r || typeof r !== "object" || typeof r.id !== "string" || !/^(agent:)?[0-9a-f]{16}$/.test(r.id) || typeof r.name !== "string") return;
  const name = r.name.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 140);
  return name ? { id: r.id, name, ...(typeof r.agent === "string" && (AGENT_IDS as readonly string[]).includes(r.agent) ? { agent: r.agent } : {}) } : undefined;
};
export type QueryOp = { op: "query"; dry?: boolean } & (
  | { q: "workspaces" }
  | { q: "workspaceInfo"; ws: string }
  | { q: "workspaceJob"; job: WorkspaceJob }
  | { q: "conversations"; limit: number; /** Read by an agent on its own: without what the person keeps from agents, and stripped of anything like a key. */ agents?: true }
  | { q: "transcript"; thread: string; max: number; agents?: true; /** For agents: with every command and its output, of the latest reply or of this one. An older daemon leaves it out. */ detail?: true; reply?: number; /** Who reads it: shown on the messages there. */ reader?: ReaderRef }
  | { q: "status"; thread: string }
  | { q: "agents" }
  | { q: "models"; agent: string }
  | { q: "notes"; query: Record<string, unknown> }
  | { q: "fs"; fs: Record<string, unknown> }
  | { q: "p2p"; sdp: string });
/** A task for an agent on the receiving device's own calendar (daemon/schedule.ts). */
export type ScheduleOp = { op: "schedule"; prompt: string; at: number; every?: number; title?: string; ws: string; agent: string; model?: string; effort?: string; dry?: boolean };
/** Stop the reply running in a conversation on the receiving device (its queued messages stay). */
export type StopOp = { op: "stop"; thread: string; dry?: boolean };
/** Set the model (and effort) a conversation on the receiving device uses from its next reply; none: back to the agent's default. */
export type ModelOp = { op: "model"; thread: string; model?: string; effort?: string; dry?: boolean };
/**
 * Fetch a file from the SENDING device into a workspace on the receiving one ("send this file there"): the receiving device pulls it over the
 * usual read-only transfer, so the sender's own rules (no secrets, no .git, workspaces only) apply to what leaves it.
 */
export type FetchOp = { op: "fetch"; ws: string; path: string; fromWs: string; fromPath: string; dry?: boolean };
/** An agent whose session is on the receiving device is called from a chat on the sending one, which follows the reply and runs its helpers itself (daemon/desks.ts). */
export type DeskOp = { op: "desk"; persona: string; dry?: boolean } & (
  | { q: "observe"; thread: string; cursor?: string; /** Of its own accord, not because the person asked for a watch. */ follow?: true }
  | { q: "deliver"; thread: string; id: string; kind: "watch" | "later"; text: string }
  | { q: "call"; delegated?: true; participation?: true; prompt: string; said: string; heard: string; title: string; thread: string; wsName: string; hints?: true; team?: string; /** That chat is a channel. */ channel?: true; attached?: Handed[] }
  | { q: "updates"; thread: string; job: string; after: number; /** Reading is confirmed: what it is given counts as read only once its id comes back here. */ got?: string[] }
  /** A piece of a file on a card of the channel, kept on the receiving device, that this agent is answering in. */
  | { q: "asset"; thread: string; job: string; id: string; offset: number }
  /** A piece of a file the agent is putting on a card just now: only what it offered with that request. */
  | { q: "piece"; job: string; id: string; offset: number }
  | { q: "poll"; job: string; /** The widget pages it has. */ have?: string[] }
  | { q: "stop"; job: string }
  /** What the person did in a widget of the reply it follows. */
  | { q: "event"; job: string; widget: string; data: string }
  /** The person answered a question the agent asked in a chat of the sending device. `late`: after that reply ended, so its next message there tells it. */
  | { q: "answer"; ask: string; answer: string; late?: true }
  /** One small question about the last exchange in a chat of the sending device, answered at once; `posted` says that what came of it is in that chat. */
  | { q: "look"; /** An agent that read it first thought this one should, too. */ brought?: string; prompt: string; heard: string; title: string; thread: string; wsName: string; named?: true; /** By chance, not because the words fit. */ random?: true; /** Again, now with what the coding agent ran: it asked for that (`open`). */ opened?: true }
  | { q: "posted"; job: string; text: string }
  /** It may not read these chats of the sending device any more, or they are gone: what it kept about them goes too. */
  | { q: "forget"; threads: string[] }
  | { q: "report"; job: string; id: string; state: "done" | "error" | "stopped"; report: string });
/** Setting up the channel's WebRTC wire (daemon/peerrtc.ts): the only request the server relays between devices. */
/**
 * A browser of the account introduces itself to this device through the asking one, instead of through the server: the same two sealed
 * requests the server may relay, and checked the same way here. The device in between cannot read them.
 */
export type DashOp = { op: "dash"; method: "e2e.open" | "e2e.rpc"; params: Record<string, unknown>; dry?: boolean };
export type RtcOp = { op: "rtc"; sdp: string; ice: RtcIceServer[]; dry?: boolean };
export type PeerOp = ShellOp | SendOp | QueryOp | ScheduleOp | StopOp | ModelOp | FetchOp | RtcOp | DeskOp | DashOp;
/** The largest file piece one channel message carries (channel envelopes are capped at 400 KB). */
export const PEER_FS_CHUNK = 192 * 1024;

/** Model and effort ids as the agents' CLIs take them. */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/, EFFORT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A widget's page as devices name it to each other: the widget and a hash of what is in it. */
export const PAGE_KEY = /^[0-9a-f]{16}:[0-9a-z]{1,16}$/, PAGES = 20;
export function validPeerOp(v: unknown): PeerOp | null {
  if (!isObj(v)) return null;
  if (v.dry !== undefined && typeof v.dry !== "boolean") return null;
  const dry = v.dry === true ? { dry: true as const } : {};
  if (v.op === "shell") {
    const command = typeof v.command === "string" && v.command.trim().length >= 1 && v.command.length <= PEER_LIMITS.command && !CTRL_NOT_TEXT.test(v.command) ? v.command : null;
    const timeout = v.timeout === undefined ? PEER_LIMITS.timeoutDefault : typeof v.timeout === "number" && Number.isInteger(v.timeout) && v.timeout >= 1 && v.timeout <= PEER_LIMITS.timeoutMax ? v.timeout : null;
    const shell = v.shell === undefined ? undefined : typeof v.shell === "string" && /^[a-z0-9_-]{1,24}$/.test(v.shell) ? v.shell : null;
    const ws = v.ws === undefined ? undefined : typeof v.ws === "string" && ID.test(v.ws) ? v.ws : null;
    if (command === null || timeout === null || shell === null || ws === null) return null;
    return { op: "shell", command, timeout, ...(shell ? { shell } : {}), ...(ws ? { ws } : {}), ...dry };
  }
  if (v.op === "dash") {
    const params = v.method === "e2e.open" || v.method === "e2e.rpc" ? validateRpc(v.method, v.params) : null;
    return params ? { op: "dash", method: v.method as DashOp["method"], params } : null;
  }
  if (v.op === "rtc") {
    const ice = validIceServers(v.ice);
    return validDataChannelSdp(v.sdp) && ice ? { op: "rtc", sdp: v.sdp, ice } : null;
  }
  if (v.op === "query") {
    switch (v.q) {
      case "workspaceJob": {
        const job = workspaceJob(v.job);
        return job && !v.dry ? { op: "query", q: "workspaceJob", job } : null;
      }
      case "workspaceInfo": return typeof v.ws === "string" && ID.test(v.ws) ? { op: "query", q: "workspaceInfo", ws: v.ws, ...dry } : null;
      case "workspaces": return { op: "query", q: "workspaces", ...dry };
      case "conversations": { const limit = v.limit === undefined ? 20 : typeof v.limit === "number" && Number.isInteger(v.limit) && v.limit >= 1 && v.limit <= 50 ? v.limit : null; return limit === null ? null : { op: "query", q: "conversations", limit, ...(v.agents === true ? { agents: true as const } : {}), ...dry }; }
      case "transcript": {
        const reader = validReader(v.reader);
        const max = typeof v.max === "number" && Number.isInteger(v.max) && v.max >= 1000 && v.max <= CAL_LIMITS.context ? v.max : null;
        return typeof v.thread === "string" && HEX16.test(v.thread) && max !== null ? { op: "query", q: "transcript", thread: v.thread, max, ...(v.agents === true ? { agents: true as const } : {}), ...(v.detail === true ? { detail: true as const } : {}), ...(typeof v.reply === "number" && Number.isInteger(v.reply) && v.reply >= 1 && v.reply <= 100_000 ? { reply: v.reply } : {}), ...(reader ? { reader } : {}), ...dry } : null;
      }
      case "status": return typeof v.thread === "string" && HEX16.test(v.thread) ? { op: "query", q: "status", thread: v.thread, ...dry } : null;
      case "agents": return { op: "query", q: "agents", ...dry };
      case "models": return typeof v.agent === "string" && (AGENT_IDS as readonly string[]).includes(v.agent) ? { op: "query", q: "models", agent: v.agent, ...dry } : null;
      case "notes": { const query = validNotesQuery(v.query); return query ? { op: "query", q: "notes", query: query as Record<string, unknown>, ...dry } : null; }
      case "fs": { const fs = validateRpc("remote.fs", v.fs); return fs ? { op: "query", q: "fs", fs, ...dry } : null; }
      case "p2p": { const p = validateRpc("remote.p2p", { sdp: v.sdp }); return p && typeof p.sdp === "string" ? { op: "query", q: "p2p", sdp: p.sdp, ...dry } : null; }
      default: return null;
    }
  }
  if (v.op === "desk") {
    const text = (x: unknown, max: number, empty = true) => typeof x === "string" && x.length <= max && (empty || !!x.trim()) && !CTRL_NOT_TEXT.test(x) ? x : null, id = (x: unknown) => typeof x === "string" && HEX16.test(x) ? x : null;
    const persona = id(v.persona), job = id(v.job);
    if (!persona) return null;
    if (v.q === "observe") {
      const thread = id(v.thread), cursor = text(v.cursor, 64);
      return thread && (v.cursor === undefined || cursor !== null) ? { op: "desk", q: "observe", persona, thread, ...(cursor ? { cursor } : {}), ...(v.follow === true ? { follow: true as const } : {}) } : null;
    }
    if (v.q === "deliver") {
      const thread = id(v.thread), key = id(v.id), body = text(v.text, 6000, false);
      return thread && key && body && (v.kind === "watch" || v.kind === "later") ? { op: "desk", q: "deliver", persona, thread, id: key, kind: v.kind, text: body } : null;
    }
    if (v.q === "stop") return job ? { op: "desk", q: "stop", persona, job } : null;
    if (v.q === "poll") { const have = v.have === undefined ? [] : Array.isArray(v.have) && v.have.length <= PAGES && v.have.every((x) => typeof x === "string" && PAGE_KEY.test(x)) ? v.have as string[] : null; return job && have ? { op: "desk", q: "poll", persona, job, ...(have.length ? { have } : {}) } : null; }
    if (v.q === "answer") { const ask = id(v.ask), answer = text(v.answer, ASK_LIMITS.answer, false); return ask && answer ? { op: "desk", q: "answer", persona, ask, answer, ...(v.late === true ? { late: true as const } : {}) } : null; }
    if (v.q === "event") { const e = validWidgetEvent({ thread: v.job, widget: v.widget, data: v.data }); return e ? { op: "desk", q: "event", persona, job: e.thread, widget: e.widget, data: e.data } : null; }
    if (v.q === "report") { const report = text(v.report, 12_000), helper = id(v.id); return job && helper && report !== null && (v.state === "done" || v.state === "error" || v.state === "stopped") ? { op: "desk", q: "report", persona, job, id: helper, state: v.state, report } : null; }
    if (v.q === "look") { const prompt = text(v.prompt, 1000, false), heard = text(v.heard, v.opened === true ? 10_000 : 4000), title = text(v.title, 100), wsName = text(v.wsName, 100), thread = id(v.thread); return prompt !== null && heard !== null && title !== null && wsName !== null && thread ? { op: "desk", q: "look", persona, prompt, heard, title, thread, wsName, ...(v.named === true ? { named: true as const } : {}), ...(v.random === true ? { random: true as const } : {}), ...(v.opened === true ? { opened: true as const } : {}), ...(typeof v.brought === "string" && text(v.brought, 60) ? { brought: v.brought } : {}) } : null; }
    if (v.q === "forget") { const l = Array.isArray(v.threads) && v.threads.length <= 200 ? v.threads.map(id) : []; return l.length && l.every(Boolean) ? { op: "desk", q: "forget", persona, threads: l as string[] } : null; }
    if (v.q === "updates") { const thread = id(v.thread); return job && thread && typeof v.after === "number" && Number.isSafeInteger(v.after) && v.after >= 0 && (v.got === undefined || Array.isArray(v.got) && v.got.length <= 100 && v.got.every((x) => typeof x === "string" && /^[0-9a-f]{12,16}$/.test(x))) ? { op: "desk", q: "updates", persona, thread, job, after: v.after, ...(v.got ? { got: v.got as string[] } : {}) } : null; }
    if (v.q === "asset" || v.q === "piece") {
      const thread = id(v.thread), file = id(v.id), offset = typeof v.offset === "number" && Number.isSafeInteger(v.offset) && v.offset >= 0 ? v.offset : null;
      if (!job || !file || offset === null) return null;
      return v.q === "piece" ? { op: "desk", q: "piece", persona, job, id: file, offset } : thread ? { op: "desk", q: "asset", persona, thread, job, id: file, offset } : null;
    }
    if (v.q === "posted") { const said = text(v.text, 600, false); return job && said !== null ? { op: "desk", q: "posted", persona, job, text: said } : null; }
    if (v.q !== "call") return null;
    const prompt = text(v.prompt, 8000), said = text(v.said, 8000), heard = text(v.heard, 20_000), title = text(v.title, 100), wsName = text(v.wsName, 100), thread = id(v.thread);
    return prompt !== null && said !== null && heard !== null && title !== null && wsName !== null && thread ? { op: "desk", q: "call", persona, prompt, said, heard, title, thread, wsName, ...(v.delegated === true ? { delegated: true as const } : {}), ...(v.participation === true ? { participation: true as const } : {}), ...(v.hints === true ? { hints: true as const } : {}), ...(typeof v.team === "string" && text(v.team, 6000) ? { team: v.team } : {}), ...(v.channel === true ? { channel: true as const } : {}), ...(validHanded(v.attached).length ? { attached: validHanded(v.attached) } : {}) } : null;
  }
  if (v.op === "fetch") {
    const ws = typeof v.ws === "string" && ID.test(v.ws) ? v.ws : null;
    const fromWs = typeof v.fromWs === "string" && v.fromWs.length >= 1 && v.fromWs.length <= 100 && !/[\x00-\x1f\x7f]/.test(v.fromWs) ? v.fromWs : null;
    const path = relPath(v.path), fromPath = relPath(v.fromPath);
    return ws && fromWs && path && fromPath ? { op: "fetch", ws, path, fromWs, fromPath, ...dry } : null;
  }
  if (v.op === "stop") return typeof v.thread === "string" && HEX16.test(v.thread) ? { op: "stop", thread: v.thread, ...dry } : null;
  if (v.op === "model") {
    const model = v.model === undefined ? undefined : typeof v.model === "string" && MODEL_ID.test(v.model) ? v.model : null;
    const effort = v.effort === undefined ? undefined : typeof v.effort === "string" && EFFORT_ID.test(v.effort) ? v.effort : null;
    if (typeof v.thread !== "string" || !HEX16.test(v.thread) || model === null || effort === null) return null;
    return { op: "model", thread: v.thread, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...dry };
  }
  if (v.op === "schedule") {
    const prompt = typeof v.prompt === "string" && v.prompt.trim().length >= 1 && v.prompt.length <= CAL_LIMITS.prompt && !CTRL_NOT_TEXT.test(v.prompt) ? v.prompt : null;
    const at = typeof v.at === "number" && Number.isSafeInteger(v.at) && v.at > 0 ? v.at : null;
    const every = v.every === undefined ? undefined : typeof v.every === "number" && Number.isInteger(v.every) && v.every >= CAL_LIMITS.minEvery && v.every <= CAL_LIMITS.maxEvery ? v.every : null;
    const title = v.title === undefined ? undefined : typeof v.title === "string" && v.title.length <= CAL_LIMITS.title && !/[\x00-\x1f\x7f]/.test(v.title) ? v.title : null;
    const ws = typeof v.ws === "string" && ID.test(v.ws) ? v.ws : null;
    const agent = typeof v.agent === "string" && (AGENT_IDS as readonly string[]).includes(v.agent) ? v.agent : null;
    const model = v.model === undefined ? undefined : typeof v.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(v.model) ? v.model : null;
    const effort = v.effort === undefined ? undefined : typeof v.effort === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(v.effort) ? v.effort : null;
    if (!prompt || !at || every === null || title === null || !ws || !agent || model === null || effort === null) return null;
    return { op: "schedule", prompt, at, ...(every ? { every } : {}), ...(title ? { title } : {}), ws, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...dry };
  }
  if (v.op === "send") {
    const message = typeof v.message === "string" && v.message.trim().length >= 1 && v.message.length <= PEER_LIMITS.message && !CTRL_NOT_TEXT.test(v.message) ? v.message : null;
    if (message === null) return null;
    if (v.thread !== undefined) { // an existing conversation: its workspace and agent are the receiving device's own record, never the sender's say-so
      if (typeof v.thread !== "string" || !HEX16.test(v.thread) || v.ws !== undefined || v.agent !== undefined || v.model !== undefined || v.effort !== undefined) return null;
      return { op: "send", message, thread: v.thread, ...dry };
    }
    const ws = typeof v.ws === "string" && ID.test(v.ws) ? v.ws : null;
    const agent = typeof v.agent === "string" && (AGENT_IDS as readonly string[]).includes(v.agent) ? v.agent : null;
    const model = v.model === undefined ? undefined : typeof v.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(v.model) ? v.model : null;
    const effort = v.effort === undefined ? undefined : typeof v.effort === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(v.effort) ? v.effort : null;
    if (!ws || !agent || model === null || effort === null) return null;
    return { op: "send", message, ws, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...dry };
  }
  return null;
}
