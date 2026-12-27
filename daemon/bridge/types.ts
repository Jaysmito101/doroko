import type { AskExtra, Block } from "../../shared/agentchat.ts";
import type { NoticeLevel } from "../../shared/bridge.ts";
import type { Logger } from "../log.ts";

/**
 * The shapes everything in the bridge is built from.
 *
 * A Capability is one area of the bridge (ask, notify, calendar, the person's tools, ...), defined in one file under capabilities/.
 * It declares its actions (each an HTTP route and a callable address), their inputs, and its documentation. Everything an agent sees is
 * derived from these declarations: HTTP routes, MCP tools, the skills at /skill, the catalog, the prompt preamble, and the skill links
 * on answers and errors. Adding a capability is writing one module and listing it in capabilities/index.ts.
 *
 * The tree an agent browses:  section → capability → action, plus runtime children (the person's tools and skills) → group → child.
 * Addresses: "<capability>.<action>" for actions (calendar.create), "<capability>/<child>" for children (tools/deploy).
 */

export type BridgeMode = "chat" | "run" | "continuous";
export type AskBlock = { id: string; question: string; options: string[]; allowText: boolean } & AskExtra;
export type ProcessBlock = Extract<Block, { k: "process" }>;
export type CheckpointBlock = Extract<Block, { k: "checkpoint" }>;
export type WaitBlock = Extract<Block, { k: "wait" }>;
/** What an agent can learn about its own use (usage.self). */
export type SelfUsage = {
  context?: number; replies: number; compacted: boolean;
  thisReply: { input: number; output: number; cached?: number; cost?: number; seconds: number };
  conversation: { input: number; output: number; cached?: number; cost?: number };
};

/** What an agent without file access works through (capabilities/mind.ts). */
export type PlanInput = { task: string; thread?: string; device?: string; reply?: string; replyDevice?: string; afterSec?: number; at?: string; durationSec?: number; until?: string };
export type RoomHooks = {
  list(): unknown; search(text: string): unknown; /** `about`: what a new file is for. */ read(path: string, from?: number, max?: number): Promise<unknown>; write(path: string, text: string, about?: string): unknown; append(path: string, text: string, about?: string): unknown;
  edit(path: string, find: string, replace: string): unknown; move(path: string, to: string): unknown; remove(path: string): unknown;
  run(code: string): Promise<unknown>;
  /** Something the person attached to this message. */ keep(name: string | undefined, path: string, about?: string): unknown; show(path: string, caption?: string): unknown;
};
export type MindHooks = {
  /** It has file tools of its own in its room. */ direct?: boolean;
  plan(kind: "watch" | "later", input: PlanInput): Promise<unknown>;
  plans(): unknown;
  cancelPlan(id: string): unknown;
  helper(task: string, workspace: string | undefined, sec?: number): Promise<unknown>; helperWait(sec?: number): Promise<unknown>; helperStop(): unknown;
  /** Its own folder (daemon/rooms.ts). */ room: RoomHooks;
  /** Its own earlier conversations. */ recollect(about: string): string; recollected(id: string): string;
  chats(device?: string, search?: string): Promise<string>; read(id: string, device: string | undefined, max: number): Promise<string>;
  errand(e: { message: string; id?: string; workspace?: string; agent?: string; device?: string }): Promise<unknown>; errandWait(id: string, device: string | undefined, sec: number): Promise<string>;
};
/** The person's agents, as whoever answers in a chat can reach them (daemon/team.ts). */
export type TeamHooks = {
  list(): Promise<string>; ask(q: { agent: string; message: string; where?: string; sec: number }): Promise<unknown>;
  wait(id: string, sec: number): Promise<unknown>; post(m: { message: string; where: string }): Promise<unknown>;
  /** Whether one reads along in this chat. Without a name: the one that asks. */ reading(q: { agent?: string; on: boolean }): Promise<unknown>;
};
/** How a session shows things in its conversation (chat mode only; other modes leave these out). */
export type BridgeHooks = {
  /** Set: this session is an agent's, and sees only what registry.ts lists for one. */
  mind?: MindHooks;
  /** Set while there are agents to call into this conversation. */
  team?: TeamHooks;
  mentor?: { status(): unknown; record(input: Record<string, unknown>): unknown };
  /** Only while personalities are on. */
  persona?: { current(): unknown; skill(): string; remember(text: string): unknown; learn(note: string): unknown; recall(about: string): string; note(v: { kind: string; topic: string; text: string }): unknown; judge(id: string, held: boolean): unknown; update(v: Record<string, unknown>): unknown; use(id: string): unknown; create(v: Record<string, unknown>): unknown };
  ask?(a: AskBlock): void;
  /** "open": the reply ended but the card stays answerable (its answer then starts the next message). */
  settle?(id: string, state: "answered" | "expired" | "cancelled" | "open", answer?: string, extra?: Partial<AskBlock>): void;
  notice?(n: { level: NoticeLevel; title: string; body: string }): void;
  progress?(p: { label: string; value?: number; max?: number; done: boolean }): void;
  scheduled?(s: { id: string; title: string; at: number; every?: number }): void;
  /** Show a widget, or change one shown in this reply (only the fields given). */
  widget?(w: { id: string; title?: string; html?: string; data?: string; height?: number }): void;
  /** Attach an image or video directly to the current reply (captured screen/window, recorded video, or workspace media). */
  media?(m: { id: string; kind: "image" | "video" | "document"; name: string; mime: string; size: number; caption?: string }): void;
  /** Show a background process, or update the one with this id (wherever it is in the conversation, even after the reply ended). */
  process?(p: ProcessBlock): void;
  /** Show a wait, or update the one with this id (also after the reply ended). */
  wait?(w: WaitBlock): void;
  /** Record a checkpoint in the reply, and list the ones the conversation has (newest last). */
  checkpoint?(c: CheckpointBlock): void;
  checkpoints?(): CheckpointBlock[];
  checkpointRestored?(id: string): void;
  /** Tokens, cost and context so far. */
  usage?(): SelfUsage;
  /** Start the next message in this conversation (queued while a reply runs), e.g. when something waited for happened after the reply ended. */
  resume?(prompt: string, via: "event" | "answer"): void;
};

/** One agent process's connection. Created by open(), ended by close() when the process exits. */
export type Session = {
  id: string; hash: string; logger?: Logger; mode: BridgeMode; ws: string; cwd: string; agent: string; thread?: string; model?: string; effort?: string;
  hooks: BridgeHooks; env: Record<string, string>; createdAt: number;
  /** Rate limit window. */
  window: number; calls: number;
  /** Per-reply budgets used so far (see spend). */
  used: Map<string, number>;
  mcpFile?: string;
};

export class ApiError extends Error { constructor(public status: number, msg: string) { super(msg); } }
export const bad = (msg: string) => new ApiError(400, msg);

/** Use one unit of a per-reply budget, or refuse with 429. */
export function spend(s: Session, key: string, max: number, what: string) {
  const n = s.used.get(key) ?? 0;
  if (n >= max) throw new ApiError(429, `at most ${max} ${what} per reply`);
  s.used.set(key, n + 1);
}

/**
 * One input. Validation, the MCP input schema and the docs are all generated from this, so the documented limits are the enforced ones.
 * string: one line. text: may span lines. id: a 16-hex id (usually a path parameter). Names are camelCase; snake_case is accepted too.
 */
export type Field = {
  name: string;
  type: "string" | "text" | "number" | "integer" | "boolean" | "string[]" | "enum" | "id" | "object" | "object[]";
  desc: string;
  required?: boolean;
  /** Characters (strings, and each item of string[]). */
  max?: number;
  /** Preserve indentation and blank lines in source excerpts and patches. */
  preserveWhitespace?: boolean;
  /** Numbers. */
  min?: number; maxValue?: number;
  maxItems?: number;
  values?: string[];
  /** Where it comes from over HTTP (default: the JSON body for POST, the query string otherwise). */
  in?: "path" | "query" | "body";
};

export type Action = {
  /** Addressed as "<capability>.<name>". */
  name: string;
  method: "GET" | "POST" | "DELETE";
  /** Below the capability's base path: "" or "/{id}". */
  path: string;
  summary: string;
  input?: Field[];
  /** What it answers (for the docs). */
  answer?: string;
  /** Offered as its own MCP tool, under this name. Keep these few: everything else is reachable with doroko_call. */
  mcp?: string;
  /** Answers markdown instead of JSON. */
  markdown?: boolean;
  run(s: Session, input: Record<string, any>): unknown | Promise<unknown>;
};

/** Something under a capability that exists at runtime (one of the person's tools or skills): documented and callable like an action. */
export type Child = {
  name: string; group: string; summary: string; pinned: boolean;
  /** For docs and the MCP schema; the child validates its own input. */
  input: Field[];
  doc(): string;
  run(s: Session, input: unknown): Promise<unknown> | unknown;
};

export type Capability = {
  id: string;
  /** HTTP base path, e.g. "/calendar". */
  base: string;
  /** Index heading it is listed under. */
  section: "Reach the person" | "Plan ahead" | "The person's setup" | "Where you are";
  title: string;
  summary: string;
  /** Only in these modes (default: all). Elsewhere its actions answer 409 and its skill says why. */
  modes?: BridgeMode[];
  use: string[];
  avoid: string[];
  /** Rules the code enforces, in words (limits come from BRIDGE_LIMITS, the same constants the checks use). */
  rules: string[];
  related: string[];
  example?: { action: string; input: Record<string, unknown> };
  actions: Action[];
  /** Runtime entries (the person's tools, skills), listed by group and reached at <base>/{name}. */
  children?: {
    noun: string; method: "GET" | "POST"; markdown?: boolean;
    list(s: Session): Child[];
  };
  /** The reply ended: release anything held for this session. */
  onClose?(s: Session): void;
};

export type McpContentItem = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export const MCP_CONTENT = Symbol("doroko.mcpContent");

/** Attach multimodal MCP content (e.g. captured image) to a tool result without polluting JSON HTTP responses. */
export function withMcpContent<T extends Record<string, unknown>>(result: T, content: McpContentItem[]): T {
  Object.defineProperty(result, MCP_CONTENT, { value: content, enumerable: false, configurable: true });
  return result;
}
