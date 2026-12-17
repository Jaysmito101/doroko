import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { BRIDGE_LIMITS, type CustomTool, type NoticeLevel, type Schedule } from "../shared/bridge.ts";
import { DAEMON_VERSION } from "../shared/version.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import * as schedule from "./schedule.ts";
import * as tools from "./tools.ts";
import { sendNotice } from "./uplink.ts";
import * as workspaces from "./workspaces.ts";
import { list as listNotes } from "./workspacenotes.ts";

/**
 * The Doroko bridge: a small HTTP API on loopback that an agent Doroko started can call to reach the person (ask, notify, progress),
 * schedule a follow-up run, use the tools and skills the person defined, and read its context. It also speaks MCP (streamable HTTP,
 * JSON responses) at /mcp, so agents with MCP support get the same functions as native tools.
 *
 * Security: it listens on 127.0.0.1 only, on a random port. Every request needs the bearer token of one live agent session (32 random
 * bytes, handed to that agent process in its environment, or in a 0600 file for MCP configuration, never on a command line or in the
 * prompt). A token stops working when its reply ends. Requests from browsers (an Origin header) and with a foreign Host (DNS rebinding)
 * are refused. Bodies are capped, and each session is rate limited and has per-reply caps on questions, notices and schedules.
 */

export type BridgeMode = "chat" | "run" | "continuous";
export type AskBlock = { id: string; question: string; options: string[]; allowText: boolean };
/** How a session shows things in its conversation (chat mode only). */
export type BridgeHooks = {
  ask?(a: AskBlock): void;
  settle?(id: string, state: "answered" | "expired" | "cancelled", answer?: string): void;
  notice?(n: { level: NoticeLevel; title: string; body: string }): void;
  progress?(p: { label: string; value?: number; max?: number; done: boolean }): void;
  scheduled?(s: Schedule): void;
};
type Session = {
  id: string; hash: string; logger?: Logger; mode: BridgeMode; ws: string; cwd: string; agent: string; thread?: string; model?: string; effort?: string;
  hooks: BridgeHooks; env: Record<string, string>; createdAt: number; asks: number; notices: number; schedules: number; window: number; calls: number; mcpFile?: string;
};
type Ask = AskBlock & { session: Session; state: "waiting" | "answered" | "expired" | "cancelled"; answer?: string; expiresAt: number; waiters: Set<() => void>; timer: ReturnType<typeof setTimeout> };

const sessions = new Map<string, Session>(); // sha256(token) -> session
const asks = new Map<string, Ask>();
const MAX_SESSIONS = 16, RATE = 300, MAX_WAIT_S = 100, SESSION_MAX_MS = 24 * 3600_000;
let server: ReturnType<typeof Bun.serve> | null = null;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const bridgeDir = () => join(configDir(), "bridge");

function ensureServer() {
  if (server) return server;
  try { for (const f of readdirSync(bridgeDir())) rmSync(join(bridgeDir(), f), { force: true }); } catch { /* none left over */ }
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 64 * 1024, idleTimeout: 0, fetch: handle });
  return server;
}
export const url = () => `http://127.0.0.1:${ensureServer().port}`;

/** Start a bridge session for one agent process. Call close() when the process ends. */
export function open(o: { logger?: Logger; mode: BridgeMode; ws: string; cwd: string; agent: string; thread?: string; model?: string; effort?: string; hooks?: BridgeHooks }) {
  const base = url();
  for (const s of sessions.values()) if (Date.now() - s.createdAt > SESSION_MAX_MS) closeSession(s);
  if (sessions.size >= MAX_SESSIONS) closeSession([...sessions.values()].sort((a, b) => a.createdAt - b.createdAt)[0]!);
  const token = randomBytes(32).toString("base64url");
  const env = { DOROKO_BRIDGE_URL: base, DOROKO_BRIDGE_TOKEN: token };
  const s: Session = { id: randomBytes(6).toString("hex"), hash: sha(token), ...o, hooks: o.hooks ?? {}, env, createdAt: Date.now(), asks: 0, notices: 0, schedules: 0, window: Date.now(), calls: 0 };
  sessions.set(s.hash, s);
  return {
    token, url: base,
    env: env as Record<string, string>,
    /** Short instructions for the agent's system prompt (the full guide is at /skill). */
    preamble: () => preamble(s),
    /** A 0600 file for `claude --mcp-config`, removed when the session closes. */
    claudeMcpConfig: () => {
      if (s.mcpFile) return s.mcpFile;
      mkdirSync(bridgeDir(), { recursive: true, mode: 0o700 });
      s.mcpFile = join(bridgeDir(), `${s.id}.json`);
      writeFileSync(s.mcpFile, JSON.stringify({ mcpServers: { doroko: { type: "http", url: `${base}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
      try { chmodSync(s.mcpFile, 0o600); } catch {}
      return s.mcpFile;
    },
    /** The `mcp` section of an opencode config. */
    opencodeMcp: () => ({ doroko: { type: "remote", url: `${base}/mcp`, headers: { Authorization: `Bearer ${token}` }, enabled: true } }),
    close: () => closeSession(s),
  };
}
export type BridgeSession = ReturnType<typeof open>;

function closeSession(s: Session) {
  if (!sessions.delete(s.hash)) return;
  for (const a of asks.values()) if (a.session === s && a.state === "waiting") settle(a, "cancelled");
  for (const [id, a] of asks) if (a.session === s) { clearTimeout(a.timer); asks.delete(id); }
  if (s.mcpFile) rmSync(s.mcpFile, { force: true });
}

// ---------------- asks ----------------
function settle(a: Ask, state: "answered" | "expired" | "cancelled", answer?: string) {
  if (a.state !== "waiting") return;
  a.state = state; if (answer !== undefined) a.answer = answer;
  clearTimeout(a.timer);
  try { a.session.hooks.settle?.(a.id, state, answer); } catch {}
  for (const w of a.waiters) w();
  a.waiters.clear();
}

/** The person answered a question in the dashboard (rpc chat.answer). */
export function answer(thread: string, id: string, text: string) {
  const a = asks.get(id);
  if (!a || a.session.thread !== thread) throw new Error("that question is no longer waiting");
  if (a.state !== "waiting") throw new Error(`that question was already ${a.state}`);
  if (!a.allowText && a.options.length && !a.options.includes(text)) throw new Error("pick one of the offered answers");
  settle(a, "answered", text);
  a.session.logger?.info(`bridge: question ${id} answered`);
  return { ok: true };
}
export const waiting = (thread: string) => [...asks.values()].some((a) => a.state === "waiting" && a.session.thread === thread);

async function waitFor(a: Ask, seconds: number) {
  if (a.state === "waiting" && seconds > 0) {
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); a.waiters.delete(done); resolve(); };
      const t = setTimeout(done, seconds * 1000);
      a.waiters.add(done);
    });
  }
  return { id: a.id, status: a.state, ...(a.state === "answered" ? { answer: a.answer } : {}), ...(a.state === "waiting" ? { hint: `Not answered yet. Call GET /ask/${a.id} (MCP: doroko_ask_wait) again to keep waiting.` } : {}) };
}

// ---------------- the API (shared by HTTP and MCP) ----------------
class ApiError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const bad = (msg: string) => new ApiError(400, msg);
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number, name: string, required = true): string | undefined => {
  if (v === undefined || v === null || v === "") { if (required) throw bad(`"${name}" is required`); return undefined; }
  if (typeof v !== "string") throw bad(`"${name}" must be a string`);
  const s = v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
  if (s.length > max) throw bad(`"${name}" is longer than ${max} characters`);
  if (!s && required) throw bad(`"${name}" is required`);
  return s || undefined;
};
const num = (v: unknown, name: string, min: number, max: number): number | undefined => {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max) throw bad(`"${name}" must be a number from ${min} to ${max}`);
  return n;
};
const wsName = (id: string) => { try { return workspaces.get(id).name; } catch { return "a workspace"; } };

const api = {
  context(s: Session) {
    let w: { id: string; name: string; path: string } | null = null;
    try { const x = workspaces.get(s.ws); w = { id: x.id, name: x.name, path: x.path }; } catch {}
    return {
      doroko: DAEMON_VERSION, device: hostname(), mode: s.mode, agent: s.agent, workspace: w, cwd: s.cwd, conversation: s.thread ?? null,
      canAsk: s.mode === "chat", notes: (() => { try { return listNotes(s.ws).map((n) => n.title); } catch { return []; } })(),
      tools: tools.list(s.ws).filter((t) => t.kind !== "skill").map((t) => t.name), skills: tools.list(s.ws).filter((t) => t.kind === "skill").map((t) => t.name),
    };
  },
  tools(s: Session) {
    return tools.list(s.ws).filter((t) => t.kind !== "skill").map((t) => ({ name: t.name, kind: t.kind, description: t.description, inputs: t.params }));
  },
  async runTool(s: Session, name: string, input: unknown) {
    const t = tools.find(name, s.ws);
    if (!t || t.kind === "skill") throw new ApiError(404, `no tool named "${name}" here (GET /tools lists them)`);
    let r;
    try { r = await tools.run(t, input, s.cwd, s.env); }
    catch (e) { throw bad((e as Error).message); }
    s.logger?.info(`bridge: tool ${t.name} (${t.kind}) ${r.ok ? "ok" : "failed"}${r.exit !== undefined ? `, exit ${r.exit}` : r.status ? `, HTTP ${r.status}` : ""}`);
    return r;
  },
  skills(s: Session) { return tools.list(s.ws).filter((t) => t.kind === "skill").map((t) => ({ name: t.name, description: t.description })); },
  skill(s: Session, name: string) {
    const t = tools.find(name, s.ws);
    if (!t || t.kind !== "skill") throw new ApiError(404, `no skill named "${name}" here (GET /skills lists them)`);
    return t.content ?? "";
  },
  async ask(s: Session, b: Record<string, unknown>, wait?: number) {
    if (s.mode !== "chat" || !s.hooks.ask) throw new ApiError(409, "Asking is not available in this mode: nobody is following this run live. Decide sensibly and explain your choice.");
    if (s.asks >= BRIDGE_LIMITS.asksPerTurn) throw new ApiError(429, `at most ${BRIDGE_LIMITS.asksPerTurn} questions per reply`);
    if ([...asks.values()].filter((a) => a.session === s && a.state === "waiting").length >= 2) throw new ApiError(429, "wait for your earlier question to be answered first");
    const question = str(b.question, BRIDGE_LIMITS.question, "question")!;
    let options: string[] = [];
    if (b.options !== undefined) {
      if (!Array.isArray(b.options) || b.options.length > BRIDGE_LIMITS.options) throw bad(`"options" must be a list of at most ${BRIDGE_LIMITS.options}`);
      options = [...new Set(b.options.map((o, i) => str(o, BRIDGE_LIMITS.option, `options[${i}]`)!))];
    }
    const allowText = b.allowText === true || b.allow_text === true || options.length === 0;
    const minutes = num(b.timeoutMinutes ?? b.timeout_minutes, "timeoutMinutes", 1, 24 * 60) ?? 60;
    s.asks++;
    const id = randomBytes(8).toString("hex");
    const a: Ask = { id, question, options, allowText, session: s, state: "waiting", expiresAt: Date.now() + minutes * 60_000, waiters: new Set(), timer: setTimeout(() => settle(a, "expired"), minutes * 60_000) };
    asks.set(id, a);
    s.hooks.ask({ id, question, options, allowText });
    sendNotice({ ws: s.ws, ...(s.thread ? { thread: s.thread } : {}), kind: "ask", level: "warn", title: `Question in ${wsName(s.ws)}`, body: question + (options.length ? `\n[${options.join(" / ")}]` : "") });
    s.logger?.info(`bridge: question ${id} asked in conversation ${s.thread}`);
    return waitFor(a, Math.min(wait ?? 90, MAX_WAIT_S));
  },
  async askWait(s: Session, id: string, wait?: number) {
    const a = asks.get(id);
    if (!a || a.session !== s) throw new ApiError(404, "unknown question");
    return waitFor(a, Math.min(wait ?? 90, MAX_WAIT_S));
  },
  notify(s: Session, b: Record<string, unknown>) {
    if (s.notices >= BRIDGE_LIMITS.noticesPerTurn) throw new ApiError(429, `at most ${BRIDGE_LIMITS.noticesPerTurn} notifications per reply`);
    const title = str(b.title, BRIDGE_LIMITS.noticeTitle, "title")!.replace(/\s+/g, " ");
    const body = str(b.body ?? b.message, BRIDGE_LIMITS.noticeBody, "body", false) ?? "";
    const level: NoticeLevel = b.level === "success" || b.level === "warn" || b.level === "error" ? b.level : "info";
    s.notices++;
    s.hooks.notice?.({ level, title, body });
    sendNotice({ ws: s.ws, ...(s.thread ? { thread: s.thread } : {}), kind: "notify", level, title, body });
    return { ok: true };
  },
  progress(s: Session, b: Record<string, unknown>) {
    const done = b.done === true;
    const label = str(b.label, 200, "label", !done) ?? "";
    const max = num(b.max, "max", 0, 1e9), value = num(b.value, "value", 0, 1e9);
    s.hooks.progress?.({ label, ...(value !== undefined ? { value } : {}), ...(max !== undefined ? { max } : {}), done });
    return { ok: true, shown: !!s.hooks.progress };
  },
  schedules(s: Session) { return schedule.list(s.ws).map(({ prompt, ...x }) => ({ ...x, prompt: prompt.slice(0, 300) })); },
  scheduleCreate(s: Session, b: Record<string, unknown>) {
    if (s.schedules >= BRIDGE_LIMITS.schedulesPerTurn) throw new ApiError(429, `at most ${BRIDGE_LIMITS.schedulesPerTurn} schedules per reply`);
    const prompt = str(b.prompt, BRIDGE_LIMITS.prompt, "prompt")!;
    const inMin = num(b.inMinutes ?? b.in_minutes, "inMinutes", 1, BRIDGE_LIMITS.maxDelayMin);
    let at = inMin !== undefined ? Date.now() + Math.round(inMin * 60_000) : undefined;
    if (b.at !== undefined) {
      const t = typeof b.at === "number" ? b.at : Date.parse(String(b.at));
      if (!Number.isFinite(t) || t < Date.now() - 60_000 || t > Date.now() + BRIDGE_LIMITS.maxDelayMin * 60_000) throw bad(`"at" must be an ISO time within the next ${BRIDGE_LIMITS.maxDelayMin / 1440} days`);
      at = Math.max(t, Date.now() + 30_000);
    }
    if (at === undefined) throw bad(`give "inMinutes" or "at"`);
    const every = num(b.every ?? b.everyMinutes ?? b.every_minutes, "every", BRIDGE_LIMITS.minEveryMin, BRIDGE_LIMITS.maxEveryMin);
    const title = str(b.title, 80, "title", false) ?? prompt.split("\n")[0]!.slice(0, 60);
    const newThread = b.newThread === true || b.new_thread === true;
    const sc = schedule.create({ ws: s.ws, agent: s.agent, title, prompt, ...(s.thread && !newThread ? { thread: s.thread } : {}), ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), at, ...(every ? { every: Math.round(every) } : {}), enabled: true }, "agent");
    s.schedules++;
    s.hooks.scheduled?.(sc);
    s.logger?.info(`bridge: schedule ${sc.id} created for ${new Date(sc.at).toISOString()}${sc.every ? `, every ${sc.every} min` : ""}`);
    return { id: sc.id, at: new Date(sc.at).toISOString(), every: sc.every ?? null, conversation: sc.thread ?? "new" };
  },
  scheduleCancel(s: Session, id: string) {
    const sc = schedule.list(s.ws).find((x) => x.id === id);
    if (!sc) throw new ApiError(404, "unknown schedule in this workspace");
    schedule.remove(id);
    return { ok: true };
  },
};

// ---------------- documentation for the agent ----------------
function toolLines(s: Session) {
  const all = tools.list(s.ws);
  const t = all.filter((x) => x.kind !== "skill"), k = all.filter((x) => x.kind === "skill");
  return {
    tools: t.map((x) => `- ${x.name}${x.params.length ? `(${x.params.map((p) => p.name + (p.required ? "" : "?")).join(", ")})` : ""}: ${x.description || x.kind}`),
    skills: k.map((x) => `- ${x.name}: ${x.description || "instructions"}`),
  };
}

function preamble(s: Session): string {
  const { tools: t, skills: k } = toolLines(s);
  const extra = [t.length ? `Tools the person defined for you (POST /tools/<name>): ${t.map((l) => l.slice(2).split(":")[0]).join(", ")}.` : "", k.length ? `Skills you can read (GET /skills/<name>): ${k.map((l) => l.slice(2).split(":")[0]).join(", ")}.` : ""].filter(Boolean).join(" ");
  return `Doroko bridge: a local HTTP API that connects you to Doroko and the person using it (they may be on their phone, not watching your output). ` +
    `Base URL in env DOROKO_BRIDGE_URL; send header "Authorization: Bearer <DOROKO_BRIDGE_TOKEN>" (bash: $DOROKO_BRIDGE_TOKEN, PowerShell: $env:DOROKO_BRIDGE_TOKEN; on Windows use curl.exe or Invoke-RestMethod). ` +
    `Read the full guide at GET /skill before first use. ` +
    (s.mode === "chat" ? `POST /ask asks the person a question with buttons and waits for the answer; ` : "") +
    `POST /notify sends them a notification; POST /progress shows a progress bar; POST /schedules schedules a follow-up run of you; GET /context describes where you are. ` +
    (extra ? extra + " " : "") +
    `If the "doroko" MCP server's tools are available to you, use them instead of HTTP. Never print the token.`;
}

export function guide(s: Session): string {
  const { tools: t, skills: k } = toolLines(s);
  const chat = s.mode === "chat";
  return `# Doroko bridge

You were started by Doroko, the app the person uses to run coding agents on their machines from a phone or browser. They may not be
watching your output live. This bridge is how you reach them and use what they set up for you. It is a small HTTP API on this
machine that works only while your current reply is running.

- Base URL: environment variable DOROKO_BRIDGE_URL
- Auth: header \`Authorization: Bearer <DOROKO_BRIDGE_TOKEN>\` on every request. Never print or log the token.
- bash: \`curl -s -H "Authorization: Bearer $DOROKO_BRIDGE_TOKEN" "$DOROKO_BRIDGE_URL/context"\`
- POST: \`curl -s -H "Authorization: Bearer $DOROKO_BRIDGE_TOKEN" -H "Content-Type: application/json" -d '{"title":"Done"}' "$DOROKO_BRIDGE_URL/notify"\`
- PowerShell: \`Invoke-RestMethod -Method Post -Headers @{Authorization="Bearer $env:DOROKO_BRIDGE_TOKEN"} -ContentType application/json -Body '{"title":"Done"}' "$env:DOROKO_BRIDGE_URL/notify"\` (in Windows PowerShell, \`curl\` is not curl: use \`curl.exe\`)
- Answers are JSON; errors are \`{"error": "..."}\` with a 4xx status.
- MCP: the same functions are tools of the MCP server named "doroko" (doroko_ask, doroko_ask_wait, doroko_notify, doroko_progress,
  doroko_schedule, doroko_schedules, doroko_schedule_cancel, doroko_skill, doroko_context, plus the person's tools). Prefer them when you have them.

## Ask the person and wait for the answer
${chat ? `POST /ask \`{"question": "Deploy to production now?", "options": ["Deploy", "Wait"], "allowText": true, "timeoutMinutes": 60}\`

Shows a card in the conversation (buttons for the options, a text box when allowText or when there are no options) and sends the
question to their inbox and phone. The call waits up to about 100 seconds. If the answer is not in yet you get
\`{"id": "...", "status": "waiting"}\`: call \`GET /ask/<id>\` again (each call waits up to ~100 s) until status is "answered" (read
"answer"), "expired" (they did not answer in time: continue with a safe default and say so) or "cancelled". Ask only for decisions
you cannot sensibly make yourself, keep questions short, and offer options when you can. At most ${BRIDGE_LIMITS.asksPerTurn} per reply.` : `Not available in this mode (${s.mode}): nobody follows this run live. Decide sensibly and explain what you chose.`}

## Notify
POST /notify \`{"title": "Tests pass", "body": "All 120 tests pass on the new branch.", "level": "success"}\` (level: info, success, warn, error)

Appears in the conversation and in the person's inbox, and as a notification on their phone or browser. Use it for milestones, for
results of long work, and for problems that need them; not for routine chatter. At most ${BRIDGE_LIMITS.noticesPerTurn} per reply.

## Progress
POST /progress \`{"label": "Running tests", "value": 3, "max": 10}\`: one progress bar per reply, updated in place. Send \`{"done": true}\` to remove it.
Omit value/max for an indeterminate "working on <label>" indicator.

## Schedule a follow-up run of yourself
POST /schedules \`{"prompt": "Check whether the deploy finished and report the result.", "inMinutes": 30}\`

- "at": an ISO date-time instead of inMinutes. "every": repeat every N minutes (at least ${BRIDGE_LIMITS.minEveryMin}). "title": short label.
- The run continues this conversation${chat ? "" : " (in a new conversation, since this run has none)"}; "newThread": true starts a new one instead.
- GET /schedules lists this workspace's schedules; DELETE /schedules/<id> cancels one.
- Prefer this over sleeping or polling for a long time: end your reply and let the schedule wake you.

## Tools the person defined
GET /tools lists them with their inputs. POST /tools/<name> with a JSON object of inputs runs one and returns
\`{"ok": true, "output": "...", "exit": 0}\` (scripts) or \`{"ok": true, "status": 200, "output": "..."}\` (web requests).
${t.length ? t.join("\n") : "(none defined yet)"}

## Skills
Markdown instructions the person wrote for you. GET /skills lists them; GET /skills/<name> returns one. Read a skill when its description matches your task.
${k.length ? k.join("\n") : "(none defined yet)"}

## Context
GET /context: the device, workspace, your working folder, this conversation's id, and the titles of the workspace notes.
`;
}

// ---------------- MCP (streamable HTTP, JSON responses, stateless) ----------------
const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
const BUILTIN = [
  { name: "doroko_context", description: "Where you are: device, workspace, working folder, conversation, available tools and skills.", inputSchema: obj({}) },
  { name: "doroko_skill", description: "Read the Doroko bridge guide (no name), or a skill the person wrote (by name).", inputSchema: obj({ name: { type: "string" } }) },
  { name: "doroko_ask", description: "Ask the person a question (shown with buttons in the conversation and sent to their phone) and wait up to ~100 s for the answer. If still waiting, call doroko_ask_wait with the returned id.", inputSchema: obj({ question: { type: "string" }, options: { type: "array", items: { type: "string" }, maxItems: BRIDGE_LIMITS.options }, allow_text: { type: "boolean" }, timeout_minutes: { type: "number" } }, ["question"]) },
  { name: "doroko_ask_wait", description: "Keep waiting (up to ~100 s) for the answer to an earlier doroko_ask.", inputSchema: obj({ id: { type: "string" } }, ["id"]) },
  { name: "doroko_notify", description: "Send the person a notification (conversation, inbox, phone/browser). For milestones, results and problems; not chatter.", inputSchema: obj({ title: { type: "string" }, body: { type: "string" }, level: { type: "string", enum: ["info", "success", "warn", "error"] } }, ["title"]) },
  { name: "doroko_progress", description: "Show or update this reply's progress bar; done=true removes it.", inputSchema: obj({ label: { type: "string" }, value: { type: "number" }, max: { type: "number" }, done: { type: "boolean" } }) },
  { name: "doroko_schedule", description: "Schedule a follow-up run of yourself (continues this conversation unless new_thread). Give in_minutes or at (ISO time); every_minutes repeats.", inputSchema: obj({ prompt: { type: "string" }, in_minutes: { type: "number" }, at: { type: "string" }, every_minutes: { type: "number" }, title: { type: "string" }, new_thread: { type: "boolean" } }, ["prompt"]) },
  { name: "doroko_schedules", description: "List the schedules in this workspace.", inputSchema: obj({}) },
  { name: "doroko_schedule_cancel", description: "Cancel a schedule by id.", inputSchema: obj({ id: { type: "string" } }, ["id"]) },
];

async function mcpCall(s: Session, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "doroko_context": return api.context(s);
    case "doroko_skill": return typeof args.name === "string" && args.name ? api.skill(s, args.name) : guide(s);
    case "doroko_ask": return api.ask(s, args);
    case "doroko_ask_wait": return api.askWait(s, String(args.id ?? ""));
    case "doroko_notify": return api.notify(s, args);
    case "doroko_progress": return api.progress(s, args);
    case "doroko_schedule": return api.scheduleCreate(s, args);
    case "doroko_schedules": return api.schedules(s);
    case "doroko_schedule_cancel": return api.scheduleCancel(s, String(args.id ?? ""));
    default: return api.runTool(s, name, args);
  }
}

async function mcp(s: Session, msg: unknown): Promise<unknown | null> {
  if (!isObj(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
  const id = msg.id;
  if (id === undefined) return null; // a notification (initialized, cancelled ...): nothing to answer
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const p = isObj(msg.params) ? msg.params : {};
  switch (msg.method) {
    case "initialize": {
      const want = typeof p.protocolVersion === "string" && MCP_VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : MCP_VERSIONS[0];
      return ok({ protocolVersion: want, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "doroko", version: DAEMON_VERSION }, instructions: preamble(s) });
    }
    case "ping": return ok({});
    case "tools/list": {
      const custom = tools.list(s.ws).filter((t: CustomTool) => t.kind !== "skill").map((t) => ({ name: t.name, description: t.description || `${t.kind} tool defined in Doroko`, inputSchema: tools.inputSchema(t) }));
      return ok({ tools: [...BUILTIN.filter((b) => s.mode === "chat" || !b.name.startsWith("doroko_ask")), ...custom] });
    }
    case "tools/call": {
      const name = typeof p.name === "string" ? p.name : "";
      try {
        const r = await mcpCall(s, name, isObj(p.arguments) ? p.arguments : {});
        const isError = isObj(r) && r.ok === false;
        return ok({ content: [{ type: "text", text: typeof r === "string" ? r : JSON.stringify(r) }], isError });
      } catch (e) { return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true }); }
    }
    case "resources/list": return ok({ resources: [] });
    case "prompts/list": return ok({ prompts: [] });
    default: return { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } };
  }
}

// ---------------- HTTP ----------------
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

async function handle(req: Request): Promise<Response> {
  const port = server?.port;
  const host = req.headers.get("host") ?? "";
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json({ error: "bad host" }, 421);
  if (req.headers.get("origin") || req.headers.get("sec-fetch-site")) return json({ error: "browsers may not call the bridge" }, 403);
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get("authorization") ?? "");
  const s = m ? sessions.get(sha(m[1]!)) : undefined;
  if (!s) return json({ error: "missing or expired token (it only works while the reply that received it is running)" }, 401);
  const now = Date.now();
  if (now - s.window > 60_000) { s.window = now; s.calls = 0; }
  if (++s.calls > RATE) return json({ error: "slow down" }, 429);

  const u = new URL(req.url);
  const path = u.pathname.replace(/\/+$/, "") || "/";
  const method = req.method;
  let body: Record<string, unknown> = {};
  if (method === "POST") {
    const raw = await req.text();
    if (raw.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return json(path === "/mcp" ? { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } } : { error: "body must be JSON" }, 400); }
      if (path === "/mcp") {
        if (Array.isArray(parsed)) {
          const out = (await Promise.all(parsed.slice(0, 20).map((x) => mcp(s, x)))).filter((x) => x !== null);
          return out.length ? json(out) : new Response(null, { status: 202 });
        }
        const r = await mcp(s, parsed);
        return r === null ? new Response(null, { status: 202 }) : json(r);
      }
      if (!isObj(parsed)) return json({ error: "body must be a JSON object" }, 400);
      body = parsed;
    }
  }
  try {
    const wait = num(u.searchParams.get("wait") ?? undefined, "wait", 0, MAX_WAIT_S);
    if (method === "GET" && (path === "/" || path === "/skill" || path === "/guide")) return new Response(guide(s), { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" } });
    if (method === "GET" && path === "/context") return json(api.context(s));
    if (method === "GET" && path === "/tools") return json(api.tools(s));
    const tool = /^\/tools\/([a-z][a-z0-9_-]{0,39})$/.exec(path);
    if (method === "POST" && tool) return json(await api.runTool(s, tool[1]!, body));
    if (method === "GET" && path === "/skills") return json(api.skills(s));
    const sk = /^\/skills\/([a-z][a-z0-9_-]{0,39})$/.exec(path);
    if (method === "GET" && sk) return new Response(api.skill(s, sk[1]!), { headers: { "content-type": "text/markdown; charset=utf-8" } });
    if (method === "POST" && path === "/ask") return json(await api.ask(s, body, wait));
    const ak = /^\/ask\/([0-9a-f]{16})$/.exec(path);
    if (method === "GET" && ak) return json(await api.askWait(s, ak[1]!, wait));
    if (method === "POST" && path === "/notify") return json(api.notify(s, body));
    if (method === "POST" && path === "/progress") return json(api.progress(s, body));
    if (method === "GET" && path === "/schedules") return json(api.schedules(s));
    if (method === "POST" && path === "/schedules") return json(api.scheduleCreate(s, body));
    const sc = /^\/schedules\/([0-9a-f]{16})$/.exec(path);
    if (method === "DELETE" && sc) return json(api.scheduleCancel(s, sc[1]!));
    if (path === "/mcp") return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "use POST" } }, 405);
    return json({ error: "not found (GET /skill describes the API)" }, 404);
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message }, e.status);
    s.logger?.warn(`bridge: ${method} ${path} failed: ${(e as Error).message.slice(0, 200)}`);
    return json({ error: (e as Error).message.slice(0, 300) }, 500);
  }
}

/** For tests. */
export function _reset() { for (const s of [...sessions.values()]) closeSession(s); server?.stop(true); server = null; }
