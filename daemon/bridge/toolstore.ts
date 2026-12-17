import { mkdirSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { BRIDGE_LIMITS, TOOL_NAME, toolUrl, validateToolInput, type CustomTool, type CustomToolView } from "../../shared/bridge.ts";
import { agentEnv } from "../agentenv.ts";
import { writeAtomic } from "../atomicfile.ts";
import { configDir } from "../paths.ts";

/**
 * Tools and skills the person defined for agents on this device (see shared/bridge.ts). Kept in the daemon's private config folder (0600),
 * because http tools may hold secret headers: those values are used here and never sent back to the dashboard or shown to the agent.
 * (An agent with full CLI access could still read this file, so a secret header hides the key from the conversation, not from the agent.)
 */
const file = () => join(configDir(), "agent-tools.json");
const HEX = /^[0-9a-f]{16}$/;

function read(): CustomTool[] {
  try {
    const v = JSON.parse(readFileSync(file(), "utf8"));
    return Array.isArray(v) ? v.filter((t): t is CustomTool => !!t && typeof t === "object" && HEX.test(t.id) && TOOL_NAME.test(t.name) && Array.isArray(t.params)).slice(0, BRIDGE_LIMITS.tools) : [];
  } catch { return []; }
}
function write(list: CustomTool[]) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeAtomic(file(), JSON.stringify(list));
}

export const view = (t: CustomTool): CustomToolView => {
  const { headers, ...rest } = t;
  return { ...rest, ...(headers ? { headerNames: Object.keys(headers) } : {}) };
};

/** Everything (dashboard), or what an agent in `ws` may use. */
export function list(ws?: string): CustomTool[] {
  const all = read();
  return ws === undefined ? all : all.filter((t) => t.enabled && (!t.ws || t.ws === ws));
}
export const listViews = () => read().map(view);

export function find(name: string, ws: string): CustomTool | undefined {
  return list(ws).find((t) => t.name === name);
}

export function save(raw: Record<string, unknown>): CustomToolView {
  const p = validateToolInput(raw);
  if (!p) throw new Error("invalid tool");
  const all = read();
  const old = p.id ? all.find((t) => t.id === p.id) : undefined;
  if (p.id && !old) throw new Error("unknown tool");
  if (all.some((t) => t.name === p.name && t.id !== p.id && (t.ws ?? "") === (p.ws ?? ""))) throw new Error(`a tool named "${p.name}" already exists there`);
  if (!old && all.length >= BRIDGE_LIMITS.tools) throw new Error(`at most ${BRIDGE_LIMITS.tools} tools and skills per device`);
  let headers: Record<string, string> | undefined;
  if (p.kind === "http") {
    headers = {};
    for (const h of p.headers ?? []) {
      const kept = old?.headers ? Object.entries(old.headers).find(([k]) => k.toLowerCase() === h.name.toLowerCase())?.[1] : undefined;
      const value = h.value ?? kept;
      if (value === undefined) throw new Error(`header ${h.name} needs a value`);
      headers[h.name] = value;
    }
  }
  const now = Date.now();
  const { headers: _h, id: _i, ...fields } = p;
  const tool: CustomTool = { ...fields, id: old?.id ?? randomBytes(8).toString("hex"), ...(headers ? { headers } : {}), createdAt: old?.createdAt ?? now, updatedAt: now };
  write(old ? all.map((t) => (t.id === tool.id ? tool : t)) : [...all, tool]);
  return view(tool);
}

export function remove(id: string) {
  const all = read();
  if (!all.some((t) => t.id === id)) throw new Error("unknown tool");
  write(all.filter((t) => t.id !== id));
  return {};
}

// ---------------- running a tool ----------------
export type ToolResult = { ok: boolean; output: string; exit?: number; status?: number; truncated?: boolean };

const cap = (s: string) => (s.length > BRIDGE_LIMITS.output ? { text: s.slice(0, BRIDGE_LIMITS.output), truncated: true } : { text: s, truncated: false });

/** Checks the input against the tool's declared parameters and returns it with only the declared keys. */
export function checkInput(t: CustomTool, input: unknown): Record<string, string | number | boolean> {
  const obj = input === undefined || input === null ? {} : input;
  if (typeof obj !== "object" || Array.isArray(obj)) throw new Error("input must be a JSON object");
  const out: Record<string, string | number | boolean> = {};
  for (const p of t.params) {
    const v = (obj as Record<string, unknown>)[p.name];
    if (v === undefined || v === null || v === "") { if (p.required) throw new Error(`missing required input "${p.name}"`); continue; }
    if (p.type === "number") { const n = typeof v === "number" ? v : Number(v); if (!Number.isFinite(n)) throw new Error(`"${p.name}" must be a number`); out[p.name] = n; }
    else if (p.type === "boolean") { if (typeof v !== "boolean" && v !== "true" && v !== "false") throw new Error(`"${p.name}" must be true or false`); out[p.name] = v === true || v === "true"; }
    else { const s = typeof v === "string" ? v : JSON.stringify(v); if (s.length > 8000) throw new Error(`"${p.name}" is too long`); out[p.name] = s; }
  }
  return out;
}

const fill = (s: string, input: Record<string, unknown>, enc?: (x: string) => string) =>
  s.replace(/\{\{([A-Za-z_][A-Za-z0-9_]{0,39})\}\}/g, (_m, k: string) => { const v = input[k]; const x = v === undefined ? "" : String(v); return enc ? enc(x) : x; });

/** Run a script or http tool. `cwd` is the workspace (or worktree) the calling agent works in. */
export async function run(t: CustomTool, rawInput: unknown, cwd: string, extraEnv: Record<string, string> = {}): Promise<ToolResult> {
  if (t.kind === "skill") return { ok: true, output: t.content ?? "" };
  const input = checkInput(t, rawInput);
  if (t.kind === "script") {
    const argv = t.command!.map((a) => fill(a, input));
    if (!argv[0]) throw new Error("the tool's command is empty");
    let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
    try { proc = Bun.spawn(argv, { cwd, env: { ...agentEnv({}, cwd), ...extraEnv, DOROKO_TOOL: t.name }, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true }); }
    catch (e) { return { ok: false, output: `could not start ${argv[0]}: ${(e as Error).message}` }; }
    try { proc.stdin.write(JSON.stringify(input)); proc.stdin.end(); } catch { /* the program does not read stdin */ }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, (t.timeoutSec ?? 60) * 1000);
    const readAll = async (s: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder(); let out = "";
      for await (const c of s) { if (out.length <= BRIDGE_LIMITS.output) out += dec.decode(c, { stream: true }); }
      return out;
    };
    const [stdout, stderr] = await Promise.all([readAll(proc.stdout as ReadableStream<Uint8Array>), readAll(proc.stderr as ReadableStream<Uint8Array>), proc.exited]);
    clearTimeout(timer);
    const both = stdout + (stderr.trim() ? (stdout ? "\n" : "") + "[stderr]\n" + stderr : "") + (timedOut ? `\n[stopped after ${t.timeoutSec}s]` : "");
    const c = cap(both.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, ""));
    return { ok: proc.exitCode === 0 && !timedOut, output: c.text, exit: proc.exitCode ?? -1, ...(c.truncated ? { truncated: true } : {}) };
  }
  // http
  const url = fill(t.url!, input, encodeURIComponent);
  if (!toolUrl(url)) throw new Error("the tool's URL is not allowed after filling in the input");
  const u = new URL(url);
  if (t.method === "GET") for (const [k, v] of Object.entries(input)) if (!t.url!.includes(`{{${k}}}`)) u.searchParams.set(k, String(v));
  const headers = new Headers({ "user-agent": "doroko-agent-tool", accept: "application/json, text/plain;q=0.9, */*;q=0.5" });
  for (const [k, v] of Object.entries(t.headers ?? {})) headers.set(k, v);
  if (t.method !== "GET") headers.set("content-type", "application/json");
  try {
    const res = await fetch(u, { method: t.method ?? "POST", headers, body: t.method === "GET" ? undefined : JSON.stringify(input), redirect: "error", signal: AbortSignal.timeout((t.timeoutSec ?? 30) * 1000) });
    const reader = res.body?.getReader(); const dec = new TextDecoder(); let body = "";
    while (reader) { const { done, value } = await reader.read(); if (done) break; body += dec.decode(value, { stream: true }); if (body.length > BRIDGE_LIMITS.output) { try { await reader.cancel(); } catch {} break; } }
    const c = cap(body);
    return { ok: res.ok, status: res.status, output: c.text, ...(c.truncated ? { truncated: true } : {}) };
  } catch (e) { return { ok: false, output: `request failed: ${(e as Error).message}`.slice(0, 500) }; }
}

/** Input schema for an MCP client. */
export function inputSchema(t: CustomTool) {
  return {
    type: "object",
    properties: Object.fromEntries(t.params.map((p) => [p.name, { type: p.type, description: p.description }])),
    required: t.params.filter((p) => p.required).map((p) => p.name),
    additionalProperties: false,
  };
}
