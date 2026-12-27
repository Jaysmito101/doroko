import { LIMITS } from "../shared/agentchat.ts";

/**
 * Turns each agent CLI's machine-readable output into one small event vocabulary. Every parser is a pure function of one line,
 * keeps its own tiny state, never throws, and treats anything it does not understand as noise. Output is capped here so no
 * agent can make the thread grow without bound.
 */
export type AgentEvent =
  | { t: "textstart" }
  | { t: "text"; delta: string }
  | { t: "tool"; id: string; name: string; input: string; stepIndex?: number }
  | { t: "toolres"; id: string; ok: boolean; output: string; /** base64, as the agent sent them */ images?: string[] }
  | { t: "session"; id: string }
  | { t: "step"; name: string; state: "running" | "ok" | "error"; detail?: string; stepIndex?: number }
  | { t: "usage"; input: number; output: number; cost?: number; cached?: number }
  /** Tokens one model call read (prompt + history): the active context size. */
  | { t: "context"; tokens: number }
  | { t: "error"; text: string; limitResetAt?: number }
  | { t: "done" };

export type LineParser = (line: string) => AgentEvent[];

/** Terminal escapes and control characters out; used on everything an agent sends. */
export const clean = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
const str = (v: unknown) => (typeof v === "string" ? v : "");
/** Edits are left out below: half of a before and after would show changes that were never made. */
const EDITS = ["old_string", "oldString", "new_string", "newString", "new_source", "content", "edits"];
/** A call's input to keep, at most about `n` long. Its long texts are shortened first, so it stays whole JSON: a long command still shows, with its description. */
export const json = (v: unknown, n: number) => {
  try {
    const all = typeof v === "string" ? v : JSON.stringify(v) ?? "";
    if (all.length > n && v && typeof v === "object" && !EDITS.some((k) => k in v)) for (let most = n; most >= 60; most = Math.floor(most * 0.7)) {
      const s = JSON.stringify(v, (_, x) => typeof x === "string" ? cut(x, most) : x);
      if (s.length <= n) return s;
    }
    return cut(all, n);
  } catch { return ""; }
};
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** A count from an agent's output: a finite, non-negative whole number, or nothing. */
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e12 ? Math.round(v) : 0);
/** A usage event, or nothing at all when every number is zero. */
/** input: tokens read fresh (including cache writes); cached: tokens read from the prompt cache (much cheaper), kept apart so long conversations do not look inflated. */
const usage = (input: number, output: number, cost?: number, cached = 0): AgentEvent[] => (input || output || cached ? [{ t: "usage", input, output, cost, ...(cached ? { cached } : {}) }] : []);
const money = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e6 ? v : undefined);
const sid = (v: unknown) => (typeof v === "string" && ID.test(v) ? v : "");

function parse(line: string): any | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null; // stderr noise, banners, log lines
  try { const v = JSON.parse(t); return v && typeof v === "object" ? v : null; } catch { return null; }
}

/** Tool result content comes as a string or as a list of {type:"text"} parts. */
function textOf(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (p && typeof p === "object" ? str((p as any).text) || ((p as any).type === "image" ? "[image]" : "") : "")).filter(Boolean).join("\n");
  return "";
}
/** The pictures in a tool result: Claude Code ({source: {data}}) and MCP ({data}). Whoever stores them checks the bytes. */
function imagesOf(c: unknown): { images?: string[] } {
  const all = Array.isArray(c) ? c.filter((p) => p && typeof p === "object" && p.type === "image").map((p) => str(p.source?.data) || str(p.data)).filter(Boolean).slice(0, LIMITS.stepImages) : [];
  return all.length ? { images: all } : {};
}
/** A tool or server name as part of an "mcp__server__tool" name: letters, digits, _ and - only. */
const part = (v: unknown) => str(v).replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 40) || "tool";

/** What went wrong, from Claude Code's final "result" message: its own text, its error list, or a plain reading of its subtype. */
function resultError(m: any): string {
  const listed = Array.isArray(m.errors) ? m.errors.map((e: unknown) => (typeof e === "string" ? e : str((e as any)?.message))).filter(Boolean).join("; ") : "";
  const own = str(m.result) || listed;
  const why: Record<string, string> = {
    error_max_turns: "the agent stopped because it reached its turn limit",
    error_during_execution: "the agent's session failed while it was running",
    error_max_budget_usd: "the agent stopped because it reached its spending limit",
  };
  const sub = str(m.subtype);
  if (!sub || sub === "success") return own || "the agent reported an error";
  const reason = why[sub] ?? `the agent stopped (${sub})`;
  return own ? `${reason}: ${own}` : reason;
}

// ---------------- Claude Code: --output-format stream-json --verbose --include-partial-messages ----------------
export function claudeParser(): LineParser {
  const streamed = new Set<string>(); // assistant messages whose text already arrived as deltas
  const tools = new Set<string>();
  let current = "";
  let any = false;
  let limitResetAt: number | undefined;
  return (line) => {
    const m = parse(line); if (!m) return [];
    const out: AgentEvent[] = [];
    if (m.type === "system" && m.subtype === "init" && sid(m.session_id)) out.push({ t: "session", id: m.session_id });
    else if (m.type === "rate_limit_event") {
      const info = m.rate_limit_info;
      const at = info?.resetsAt;
      limitResetAt = info?.status === "rejected" && Number.isFinite(at) && at > 0 ? (at < 1e10 ? at * 1000 : at) : undefined;
    } else if (m.type === "stream_event") {
      const e = m.event;
      if (e?.type === "message_start") {
        current = str(e.message?.id);
        const u = e.message?.usage;
        if (u && typeof u === "object") { const n = count(u.input_tokens) + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens); if (n) out.push({ t: "context", tokens: n }); }
      }
      else if (e?.type === "content_block_start" && e.content_block?.type === "text") { out.push({ t: "textstart" }); if (current) streamed.add(current); }
      else if (e?.type === "content_block_delta" && e.delta?.type === "text_delta" && typeof e.delta.text === "string") { out.push({ t: "text", delta: clean(e.delta.text) }); any = true; }
    } else if (m.type === "assistant" && Array.isArray(m.message?.content)) {
      const mid = str(m.message.id);
      for (const b of m.message.content) {
        if (b?.type === "text" && typeof b.text === "string" && b.text && !streamed.has(mid)) { out.push({ t: "textstart" }, { t: "text", delta: clean(b.text) }); any = true; }
        else if (b?.type === "tool_use" && sid(b.id) && !tools.has(b.id)) { tools.add(b.id); out.push({ t: "tool", id: b.id, name: cut(clean(str(b.name)), 80), input: json(b.input, LIMITS.toolInput) }); }
      }
    } else if (m.type === "user" && Array.isArray(m.message?.content)) {
      for (const b of m.message.content) if (b?.type === "tool_result" && sid(b.tool_use_id))
        out.push({ t: "toolres", id: b.tool_use_id, ok: b.is_error !== true, output: cut(clean(textOf(b.content)), LIMITS.toolOutput), ...imagesOf(b.content) });
    } else if (m.type === "result") {
      if (!any && typeof m.result === "string" && m.result) out.push({ t: "textstart" }, { t: "text", delta: clean(m.result) });
      if (m.is_error === true || (typeof m.subtype === "string" && m.subtype.startsWith("error"))) out.push({ t: "error", text: cut(clean(resultError(m)), 500), ...(limitResetAt ? { limitResetAt } : {}) });
      const u = m.usage;
      if (u && typeof u === "object") out.push(...usage(count(u.input_tokens) + count(u.cache_creation_input_tokens), count(u.output_tokens), money(m.total_cost_usd), count(u.cache_read_input_tokens)));
      out.push({ t: "done" });
    }
    return out;
  };
}

// ---------------- OpenAI Codex: exec --json ----------------
export function codexParser(): LineParser {
  const sent = new Map<string, string>(); // call id → the input last sent: a call is sent again when its input changes (a plan's items, a patch)
  const done = new Set<string>();
  return (line) => {
    const m = parse(line); if (!m) return [];
    const out: AgentEvent[] = [];
    if (m.type === "thread.started" && sid(m.thread_id)) out.push({ t: "session", id: m.thread_id });
    else if ((m.type === "item.started" || m.type === "item.completed" || m.type === "item.updated") && m.item && typeof m.item === "object") {
      const it = m.item, id = sid(it.id), kind = str(it.type), completed = m.type === "item.completed";
      if (kind === "agent_message") { if (completed && str(it.text)) out.push({ t: "textstart" }, { t: "text", delta: clean(str(it.text)) }); }
      else if (kind === "reasoning" || !id) { /* thinking is not shown */ }
      else if (kind === "error") { // a non-fatal problem Codex reports along the way: an error line, not a tool
        // (not the warning about a flag Doroko sets itself)
        if (completed && !done.has(id) && !/^`?--dangerously-bypass-hook-trust`? is enabled/.test(str(it.message))) { done.add(id); out.push({ t: "error", text: cut(clean(str(it.message) || "the agent reported an error"), 500) }); }
      } else {
        let name = kind, input: string, output = "";
        const changes = Array.isArray(it.changes) ? it.changes.filter((c: any) => c && typeof c === "object" && typeof c.path === "string") : [];
        if (kind === "command_execution") { name = "shell"; input = cut(clean(str(it.command)), LIMITS.toolInput); output = str(it.aggregated_output) || str(it.output); }
        else if (kind === "mcp_tool_call") {
          name = `mcp__${part(it.server)}__${part(it.tool)}`;
          input = json(it.arguments ?? {}, LIMITS.toolInput);
          const err = it.error && typeof it.error === "object" ? str(it.error.message) : str(it.error);
          output = err || textOf(it.result?.content) || (it.result?.structured_content !== undefined ? json(it.result.structured_content, LIMITS.toolOutput) : "");
        }
        else if (kind === "web_search") input = json({ query: str(it.query) }, LIMITS.toolInput);
        else if (kind === "file_change") { input = json({ changes: changes.map((c: any) => ({ path: c.path, kind: str(c.kind) })) }, LIMITS.toolInput); output = changes.map((c: any) => `${str(c.kind) || "update"} ${c.path}`).join("\n"); }
        else if (kind === "todo_list") input = json({ items: Array.isArray(it.items) ? it.items : [] }, LIMITS.toolInput);
        else input = json({ ...it, id: undefined, type: undefined, status: undefined, aggregated_output: undefined }, LIMITS.toolInput);
        if (sent.get(id) !== input) { sent.set(id, input); out.push({ t: "tool", id, name: cut(clean(name), 80), input }); }
        if (completed && !done.has(id)) {
          done.add(id);
          const exit = typeof it.exit_code === "number" ? it.exit_code : 0;
          const ok = (it.status ? it.status === "completed" : true) && exit === 0 && !(kind === "mcp_tool_call" && it.error);
          out.push({ t: "toolres", id, ok, output: cut(clean(output || str(it.text)), LIMITS.toolOutput), ...imagesOf(it.result?.content) });
        }
      }
    } else if (m.type === "turn.completed") {
      const u = m.usage;
      if (u && typeof u === "object") out.push(...usage(Math.max(0, count(u.input_tokens) - count(u.cached_input_tokens)), count(u.output_tokens), undefined, count(u.cached_input_tokens)));
      out.push({ t: "done" });
    } else if (m.type === "turn.failed" || m.type === "error") out.push({ t: "error", text: cut(clean(str(m.error?.message) || str(m.message) || "the agent reported an error"), 500) });
    return out;
  };
}

// ---------------- opencode: run --format json ----------------
export function opencodeParser(): LineParser {
  const seen = new Map<string, string>();
  const finished = new Set<string>();
  return (line) => {
    const m = parse(line); if (!m) return [];
    const out: AgentEvent[] = [];
    if (sid(m.sessionID)) out.push({ t: "session", id: m.sessionID });
    const p = m.part;
    if (m.type === "text" && p && typeof p.text === "string" && p.text) out.push({ t: "textstart" }, { t: "text", delta: clean(p.text) });
    else if ((m.type === "tool_use" || m.type === "tool") && p && typeof p === "object") {
      const id = sid(p.callID) || sid(p.id); if (!id) return out;
      const st = p.state ?? {};
      const input = json(st.input ?? {}, LIMITS.toolInput);
      if (seen.get(id) !== input) { seen.set(id, input); out.push({ t: "tool", id, name: cut(clean(str(p.tool) || "tool"), 80), input }); } // again when its input fills in
      if ((st.status === "completed" || st.status === "error") && !finished.has(id)) {
        finished.add(id);
        out.push({ t: "toolres", id, ok: st.status === "completed", output: cut(clean(str(st.output) || str(st.error)), LIMITS.toolOutput),
          ...imagesOf(Array.isArray(st.attachments) ? st.attachments.map((a: any) => ({ type: "image", data: /^data:image\/[a-z]+;base64,(.+)$/s.exec(str(a?.url))?.[1] })) : []) });
      }
    } else if (m.type === "step_finish" && p && typeof p === "object") {
      const tk = p.tokens;
      if (tk && typeof tk === "object") { const n = count(tk.input) + count(tk.cache?.read) + count(tk.cache?.write); if (n) out.push({ t: "context", tokens: n }); }
      if (tk && typeof tk === "object") out.push(...usage(count(tk.input) + count(tk.cache?.write), count(tk.output), money(p.cost), count(tk.cache?.read)));
      if (p.reason === "stop") out.push({ t: "done" });
    } else if (m.type === "error") out.push({ t: "error", text: cut(clean(str(m.error?.data?.message) || str(m.error?.message) || str(m.message) || "the agent reported an error"), 500) });
    return out;
  };
}

// ---------------- Antigravity (agy): stream-json ----------------
export function antigravityParser(): LineParser {
  let emitted = false;
  const tools = new Set<string>();
  const sessions = new Set<string>();
  return (line) => {
    const m = parse(line); if (!m) return [];
    const out: AgentEvent[] = [];
    if (m.event === "init" && sid(m.conversation_id) && !sessions.has(m.conversation_id)) {
      sessions.add(m.conversation_id); out.push({ t: "session", id: m.conversation_id });
    } else if (m.event === "step_update" && m.step_update && typeof m.step_update === "object") {
      const s = m.step_update, stepType = str(s.step_type), state = str(s.state).toUpperCase();
      if (sid(s.conversation_id) && !sessions.has(s.conversation_id)) {
        sessions.add(s.conversation_id); out.push({ t: "session", id: s.conversation_id });
      }
      if (stepType === "agent_response" && typeof s.text_delta === "string") {
        if (!emitted) out.push({ t: "textstart" });
        out.push({ t: "text", delta: clean(s.text_delta) }); emitted = true;
      } else if (stepType === "tool") {
        const info = s.tool_info && typeof s.tool_info === "object" ? s.tool_info : {};
        const stepId = typeof s.step_index === "number" && Number.isInteger(s.step_index) ? String(s.step_index) : "unknown";
        const id = `agy:${sid(s.conversation_id) || "session"}:${stepId}`;
        const stepIndex = typeof s.step_index === "number" && Number.isInteger(s.step_index) && s.step_index >= 0 ? s.step_index : undefined;
        if (!tools.has(id)) {
          tools.add(id);
          out.push({ t: "tool", id, name: cut(clean(str(info.name) || str(s.tool_name) || "tool"), 80), input: json(info.parameters ?? {}, LIMITS.toolInput), ...(stepIndex !== undefined ? { stepIndex } : {}) });
        }
        if (state === "DONE" || state === "ERROR") {
          const error = info.error && typeof info.error === "object" ? str(info.error.message) : str(info.error);
          const output = error ? `${error}${info.output ? `\n${str(info.output)}` : ""}` : str(info.output);
          out.push({ t: "toolres", id, ok: state !== "ERROR" && !error, output: cut(clean(output), LIMITS.toolOutput) });
        }
      } else if (stepType !== "user_input") {
        const detail = s.subagent_info && typeof s.subagent_info === "object" ? json(s.subagent_info, LIMITS.toolOutput) : "";
        const stepIndex = typeof s.step_index === "number" && Number.isInteger(s.step_index) && s.step_index >= 0 ? s.step_index : undefined;
        out.push({ t: "step", name: cut(clean(stepType || "Agent step"), 80), state: state === "ACTIVE" ? "running" : state === "ERROR" ? "error" : "ok", ...(detail ? { detail } : {}), ...(stepIndex !== undefined ? { stepIndex } : {}) });
      }
    } else if (m.event === "result") {
      const result = m.result && typeof m.result === "object" ? m.result : {};
      if (sid(result.conversation_id) && !sessions.has(result.conversation_id)) {
        sessions.add(result.conversation_id); out.push({ t: "session", id: result.conversation_id });
      }
      const final = typeof result.response === "string" ? result.response : "";
      if (!emitted && final) out.push({ t: "textstart" }, { t: "text", delta: clean(final) });
      if (result.status === "ERROR" && typeof result.error === "string") out.push({ t: "error", text: cut(clean(result.error), 500) });
      if (typeof result.num_turns === "number") out.push({ t: "step", name: "Agent session", state: result.status === "ERROR" ? "error" : "ok", detail: `${count(result.num_turns)} turn${count(result.num_turns) === 1 ? "" : "s"}` });
      out.push({ t: "done" });
    }
    return out;
  };
}

export function parserFor(agent: string): LineParser | null {
  switch (agent) {
    case "claude-code": return claudeParser();
    case "codex": return codexParser();
    case "opencode": return opencodeParser();
    case "antigravity": return antigravityParser();
    default: return null;
  }
}
