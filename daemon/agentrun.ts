import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { CONNECTORS, findBinary } from "./agents.ts";
import type { Logger } from "./log.ts";
import { agentPolicy } from "./policy.ts";
import * as ws from "./workspaces.ts";
import * as agentlock from "./agentlock.ts";
import { promptContext } from "./workspacenotes.ts";

/**
 * Agent sessions: strictly READ-ONLY, opt-in per device.
 *  - Disabled unless the device owner enables it locally (`doroko agents on`, i.e. agents.enabled in policy.json).
 *  - Fixed argv per agent (no shell). The prompt goes in on stdin, never on the command line.
 *  - Each agent runs in its read-only/plan mode (claude: plan + edit/shell tools disallowed,
 *    codex: sandbox read-only, opencode: plan agent, agy: per-run deny rules + plan + OS sandbox).
 *  - Repos that carry agent config (hooks, MCP servers, plugins) are refused unless the owner trusts them,
 *    because that config can execute code when the agent starts.
 *  - Minimal environment, output cap, hard timeout, concurrency cap.
 */
const MAX_RUNS = 2, TIMEOUT_MS = 15 * 60_000, OUT_CAP = 256 * 1024, KEEP = 20;
export const REPO_CONFIG = [".claude", ".codex", ".opencode", ".gemini", ".mcp.json", "opencode.json", "opencode.jsonc", ".cursor"];

export const AGY_SETTINGS = JSON.stringify({ permissions: { deny: [
  "write_file(*)", "command(*)", "unsandboxed(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)",
] } });

const ARGV: Record<string, string[]> = {
  "claude-code": ["-p", "--permission-mode", "plan", "--output-format", "text", "--disallowedTools", "Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"],
  codex: ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--color", "never", "--ephemeral", "-"],
  opencode: ["run", "--agent", "plan"],
  // Streaming input keeps the user prompt off argv. Per-run deny rules override saved allow rules.
  antigravity: ["--input-format", "stream-json", "--output-format", "stream-json", "--mode", "plan", "--sandbox", "--settings", AGY_SETTINGS],
};
export const ENV_KEEP = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USER", "USERNAME", "LANG",
  "HOMEDRIVE", "HOMEPATH", "ProgramData", "ProgramFiles", "COMSPEC", "PATHEXT", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

type Run = { id: string; agent: string; ws: string; startedAt: number; endedAt: number; exit: number | null; out: string; dropped: number; proc: Bun.Subprocess | null; prompt: string };
const runs = new Map<string, Run>();

const view = (r: Run) => ({ id: r.id, agent: r.agent, ws: r.ws, startedAt: r.startedAt, running: r.endedAt === 0, exit: r.exit, prompt: r.prompt.slice(0, 200) });

export function list() { return [...runs.values()].sort((a, b) => b.startedAt - a.startedAt).map(view); }

export function start(logger: Logger, wsId: string, agent: string, prompt: string, options: { model?: string; effort?: string } = {}) {
  if (!agentPolicy().enabled) throw new Error("agent sessions are disabled on this device (enable them there with: doroko agents on)");
  if (agentlock.active()) throw new Error(`agent is busy in ${agentlock.active()!.mode} mode`);
  if ([...runs.values()].filter((r) => r.endedAt === 0).length >= MAX_RUNS) throw new Error("too many agent runs in progress");
  const c = CONNECTORS.find((x) => x.id === agent);
  const bin = c && findBinary(c);
  if (!bin) throw new Error("agent not installed");
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) throw new Error("agent is a .cmd/.bat shim; refusing to run it without a shell-safe launcher");
  const root = ws.get(wsId).path;
  if (!agentPolicy().trustRepoConfig) {
    const hit = REPO_CONFIG.find((n) => existsSync(join(root, n)));
    if (hit) throw new Error(`repo contains agent config (${hit}) that could execute code; to allow it, run on the device: doroko agents --trust-repo-config on`);
  }
  const env: Record<string, string> = {};
  for (const k of ENV_KEEP) { const v = process.env[k]; if (v !== undefined) env[k] = v; }
  env.HOME ??= homedir();
  const id = randomBytes(8).toString("hex");
  const run: Run = { id, agent, ws: wsId, startedAt: Date.now(), endedAt: 0, exit: null, out: "", dropped: 0, proc: null, prompt };
  const args = [...ARGV[agent]!];
  if (agent === "codex" && options.effort) args.unshift("-c", `model_reasoning_effort=${options.effort}`);
  const inputOption = args.lastIndexOf("-");
  const selected: string[] = [];
  if (options.model) selected.push("--model", agent === "opencode" && options.effort ? `${options.model}#${options.effort}` : options.model);
  if (options.effort && agent !== "codex" && agent !== "opencode") selected.push("--effort", options.effort);
  const optionIndex = agent === "claude-code" || agent === "opencode" ? 1 : inputOption >= 0 ? inputOption : args.length;
  args.splice(optionIndex, 0, ...selected);
  const owner = `run:${id}`;
  agentlock.claim(owner, "single run", wsId);
  let proc: Bun.Subprocess;
  try { proc = Bun.spawn([bin, ...args], { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true }); }
  catch (e) { agentlock.release(owner); throw e; }
  run.proc = proc;
  runs.set(id, run);
  logger.info(`agent run ${id} started: ${agent} in workspace ${wsId} (read-only)`);
  const body = prompt + promptContext(wsId);
  const input = agent === "antigravity" ? JSON.stringify({ event: "user", message: { content: body } }) + "\n" : body;
  proc.stdin.write(input); proc.stdin.end();

  const append = (s: string) => {
    run.out += s;
    if (run.out.length > OUT_CAP) { const cut = run.out.length - OUT_CAP; run.out = run.out.slice(cut); run.dropped += cut; }
  };
  const pump = async (stream: ReadableStream<Uint8Array>, antigravity = false) => {
    const dec = new TextDecoder();
    const clean = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
    let buffer = "", emitted = false, finalResponse = "";
    const eventLine = (line: string) => {
      try {
        const event = JSON.parse(line);
        if (event.event === "step_update" && event.step_update?.step_type === "agent_response" && typeof event.step_update.text_delta === "string") {
          append(clean(event.step_update.text_delta)); emitted = true;
        } else if (event.event === "result") {
          const result = event.result;
          if (typeof result?.response === "string") finalResponse = result.response;
          if (result?.status === "ERROR" && typeof result.error === "string") append(`\n${clean(result.error)}\n`);
        }
      } catch { /* Ignore malformed progress lines; the final response is shown when possible. */ }
    };
    for await (const chunk of stream) {
      const value = dec.decode(chunk, { stream: true });
      if (!antigravity) { append(clean(value)); continue; }
      buffer += value;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) { eventLine(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1); newline = buffer.indexOf("\n"); }
    }
    if (antigravity && buffer.trim()) eventLine(buffer);
    if (antigravity && !emitted && finalResponse) append(clean(finalResponse));
  };
  const timer = setTimeout(() => { append("\n[timed out; stopped by Doroko]\n"); proc.kill(); }, TIMEOUT_MS);
  void Promise.all([pump(proc.stdout as ReadableStream<Uint8Array>, agent === "antigravity"), pump(proc.stderr as ReadableStream<Uint8Array>), proc.exited]).then(() => {
    clearTimeout(timer);
    run.endedAt = Date.now(); run.exit = proc.exitCode; run.proc = null;
    agentlock.release(owner);
    logger.info(`agent run ${id} finished (exit ${run.exit})`);
    for (const r of [...runs.values()].filter((x) => x.endedAt).sort((a, b) => b.startedAt - a.startedAt).slice(KEEP)) runs.delete(r.id);
  });
  return view(run);
}

export function poll(id: string, from: number) {
  const r = runs.get(id);
  if (!r) throw new Error("unknown run");
  // Offsets are in "total characters ever produced"; `dropped` accounts for the capped head.
  const start = Math.max(from - r.dropped, 0);
  return { ...view(r), offset: r.dropped + r.out.length, text: r.out.slice(start), truncated: from < r.dropped };
}

export function stop(logger: Logger, id: string) {
  const r = runs.get(id);
  if (!r) throw new Error("unknown run");
  if (r.proc) { r.out += "\n[stopped by user]\n"; r.proc.kill(); logger.info(`agent run ${id} stopped`); }
  return view(r);
}
