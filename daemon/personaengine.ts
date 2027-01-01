import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv } from "./agentenv.ts";
import { parserFor } from "./agentparse.ts";
import { CONNECTORS, findBinary } from "./agents.ts";

/**
 * One question to a coding agent with nothing to act with: how the personality agents (persona.ts) run, on whichever agent and model the chat
 * uses. Each CLI is started in an empty folder, without the person's servers, hooks or instructions where it lets us, with web search or no
 * tool at all, and with anything that would need approval refused. Nothing here ever gets the full access a chat has.
 */
export type Engine = { agent: string; model?: string };
export type Answer = { text: string; tokens: number; cost: number; model?: string; spent?: { input: number; output: number; cached: number; cost?: number } };
const TIMEOUT = 180_000;

export const binaryOf = (agent: string) => { const c = CONNECTORS.find((x) => x.id === agent), bin = c && findBinary(c); return bin && !(process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) ? bin : null; };
export const installed = () => CONNECTORS.map((c) => c.id).filter((id) => binaryOf(id));

/** The person's default model, for CLIs that are started without their settings: only that one line is read. */
function defaultModel(agent: string): string | undefined {
  const ok = (m: unknown) => typeof m === "string" && /^[\w.:/@[\]-]{1,120}$/.test(m) ? m : undefined;
  try {
    if (agent === "claude-code") return ok(JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"), "utf8")).model);
    if (agent === "codex") return ok(/^\s*model\s*=\s*"([^"\n]+)"/m.exec(readFileSync(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8").split(/^\s*\[/m)[0]!)?.[1]);
  } catch { /* the CLI's own default */ }
}

/** What Codex has to act with besides web search. */
export const CODEX_OFF = ["shell_tool", "unified_exec", "apps", "plugins", "hooks", "browser_use", "computer_use", "in_app_browser", "image_generation", "memories", "view_image"];
/** Plan mode alone still lets Antigravity write and run things: these rules do not. Its own web search is the one thing it has no rule for. */
const AGY_LOCKED = JSON.stringify({ toolPermission: "strict", enableTerminalSandbox: true, allowNonWorkspaceAccess: false,
  permissions: { allow: [], deny: ["command", "write_file", "read_file", "execute_url", "read_url", "mcp"].map((x) => `${x}(*)`) } });
/** The command line and settings for one question. Its text goes on stdin. */
export function lockedArgs(e: Engine, system: string, web: boolean): { args: string[]; env: Record<string, string>; /** The CLI takes our instructions apart from the question. */ system: boolean } {
  const model = e.model ? ["--model", e.model] : [];
  switch (e.agent) {
    case "claude-code": return { system: true, env: {}, args: ["-p", ...model, "--effort", "low", "--tools", web ? "WebSearch" : "", ...(web ? ["--allowedTools", "WebSearch"] : []), "--permission-mode", "dontAsk", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
      "--no-session-persistence", "--max-budget-usd", "1", "--output-format", "stream-json", "--verbose", "--system-prompt", system] };
    case "codex": return { system: false, env: {}, args: ["exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--sandbox", "read-only", ...CODEX_OFF.flatMap((f) => ["--disable", f]), "-c", `web_search="${web ? "live" : "disabled"}"`, "-c", "model_reasoning_effort=low",
      ...model, "--json", "--skip-git-repo-check", "--color", "never", "-"] };
    case "opencode": return { system: true, args: ["run", "--pure", "--agent", "doroko-voice", "--format", "json", ...model], env: { ...(web ? { OPENCODE_ENABLE_EXA: "1" } : {}), OPENCODE_CONFIG_CONTENT: JSON.stringify({
      share: "disabled", agent: { "doroko-voice": { mode: "primary", description: "Answers one question", prompt: system, permission: { "*": "deny", ...(web ? { websearch: "allow" } : {}) } } } }) } };
    case "antigravity": return { system: false, env: {}, args: ["--input-format", "stream-json", "--output-format", "stream-json", "--mode", "plan", "--sandbox",
      "--settings", AGY_LOCKED, ...model, "--effort", "low"] };
    default: throw new Error("unknown agent");
  }
}

/** Who counts what these questions use (usagelog.ts, which needs the agents). */
export const behind: { count?: (agent: string, model: string | undefined, usage: { input: number; output: number; cached: number; cost?: number }, who?: "background" | "editor") => void } = {};
export async function ask(engine: Engine, system: string, prompt: string, web: boolean, signal?: AbortSignal, who?: "editor"): Promise<Answer> {
  const bin = binaryOf(engine.agent), parse = parserFor(engine.agent);
  if (!bin || !parse) throw new Error("that agent is not installed on this device");
  const e = { ...engine, model: engine.model ?? defaultModel(engine.agent) };
  const how = lockedArgs(e, system, web), cwd = mkdtempSync(join(tmpdir(), "doroko-persona-"));
  const full = how.system ? prompt : `${system}${web ? "" : " Use no tools and do not search the web: all you need is here."}\n\n---\n\n${prompt}`, env = agentEnv(how.env, cwd);
  const spent = { input: 0, output: 0, cached: 0 } as { input: number; output: number; cached: number; cost?: number };
  const got: Answer = { text: "", tokens: 0, cost: 0, ...(e.model ? { model: e.model } : {}) };
  let session = "", acted = false;
  try {
    const proc = Bun.spawn([bin, ...how.args], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
    proc.stdin.write(engine.agent === "antigravity" ? JSON.stringify({ event: "user", message: { content: full } }) + "\n" : full); proc.stdin.end();
    const abort = () => { proc.kill(); };
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, TIMEOUT);
    try {
      for (const line of (await new Response(proc.stdout).text()).split("\n")) {
        for (const x of parse(line)) {
          if (x.t === "text") got.text += x.delta; else if (x.t === "textstart") got.text += "\n";
          else if (x.t === "usage") { got.tokens += x.input + x.output + (x.cached ?? 0); got.cost += x.cost ?? 0; spent.input += x.input; spent.output += x.output; spent.cached += x.cached ?? 0; if (x.cost !== undefined) spent.cost = (spent.cost ?? 0) + x.cost; }
          else if (x.t === "session") session = x.id;
          else if (x.t === "tool" && !web) acted = true;
        }
        if (engine.agent === "antigravity" && line.includes('"result"')) try { const n = JSON.parse(line).result?.usage?.total_tokens; if (Number.isFinite(n)) got.tokens = n; } catch { /* not that line */ }
        if (engine.agent === "claude-code" && line.includes('"init"')) try { const m = JSON.parse(line); if (m.subtype === "init" && typeof m.model === "string") got.model = m.model.slice(0, 80); } catch { /* not that line */ }
      }
      await proc.exited;
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
    // opencode and Antigravity keep every session: this one is not the person's, so it does not stay in their list
    const forget = !session ? null : engine.agent === "opencode" ? ["session", "delete", session] : engine.agent === "antigravity" ? ["conversations", "clean", "--yes", session] : null;
    if (forget) await Bun.spawn([bin, ...forget], { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true }).exited;
    if (engine.agent === "claude-code" && !got.tokens) throw new Error(got.text.trim().slice(0, 200) || "the model was not reached"); // a usage limit is written as if it were the answer
    if (acted) throw new Error("the background agent tried to use a tool it was not given"); // nothing it says is kept
    return { ...got, spent };
  } finally { behind.count?.(engine.agent, got.model, spent, who); try { rmSync(cwd, { recursive: true, force: true }); } catch { /* still open somewhere: the system clears its temporary folder */ } }
}
