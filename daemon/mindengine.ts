import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { CODEX_OFF } from "./personaengine.ts";

/**
 * How an agent (a personality with a session of its own) runs: a lasting conversation in its own home folder (rooms.ts), where it has the CLI's
 * file tools and a shell. That it stays in there is a strict instruction (desks.ts); work anywhere else goes to a helper it asks for through the
 * bridge. The person chose to run it without a sandbox, so nothing here holds it in its folder: that rule is only an instruction. What reads along
 * uninvited has no tools at all (personaengine.ts).
 *
 * Only CLIs whose switches were tried against the real program are listed. Antigravity is not: it has no per-session way to be given the bridge.
 */
export const MIND_AGENTS = ["claude-code", "codex", "opencode"] as const;
export const canBeMind = (agent: string) => (MIND_AGENTS as readonly string[]).includes(agent);

export type MindArgs = { /** Its home. */ dir: string; model?: string; effort?: string; session?: string; system: string; bridgeUrl: string; bridgeToken: string; mcpConfig?: string; /** The person switched learning off. */ keepNotes?: boolean; /** Codex: asks the bridge for news before each tool (codexNews). Its hooks are off otherwise. */ news?: string[] };
/** Claude Code's Bash tool on Windows is Git's. Where it is not found, PowerShell takes its place. */
export function claudeShell(win = process.platform === "win32", git = Bun.which("git"), set = process.env.CLAUDE_CODE_GIT_BASH_PATH): "Bash" | "PowerShell" {
  if (!win) return "Bash";
  const roots = [...(git ? [dirname(dirname(git)), dirname(dirname(dirname(git)))] : []), join(process.env.ProgramFiles ?? "C:\\Program Files", "Git")];
  return (set && existsSync(set)) || roots.some((r) => existsSync(join(r, "bin", "bash.exe"))) ? "Bash" : "PowerShell";
}
/** What Claude Code gets. Every tool's description is in every model call, so: one shell (two cost 3,700 tokens more), and no search tools, which a shell covers. */
const claudeTools = () => [claudeShell(), "Read", "Write", "Edit", "WebSearch", "WebFetch"];
/** What each may use beside the bridge, under the name it reports. */
const TOOLS: Record<string, string[]> = {
  "claude-code": ["Bash", "PowerShell", "Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "WebFetch"],
  codex: ["shell", "file_change", "web_search"],
  opencode: ["bash", "read", "write", "edit", "patch", "apply_patch", "multiedit", "glob", "grep", "list", "websearch", "webfetch"],
};
/** The command line and settings for one reply. The message goes on stdin. */
export function mindArgs(agent: string, o: MindArgs): { args: string[]; env: Record<string, string>; /** The CLI takes our instructions apart from the message. */ system: boolean } {
  switch (agent) {
    case "claude-code":
      if (!o.mcpConfig) throw new Error("the bridge is needed to run an agent");
      return { system: true, env: {}, args: ["-p", ...(o.session ? ["--resume", o.session] : []), ...(o.model ? ["--model", o.model] : []), ...(o.effort ? ["--effort", o.effort] : []),
        "--tools", claudeTools().join(","), "--allowedTools", "mcp__doroko__doroko", ...claudeTools(), ...(o.keepNotes ? ["--disallowedTools", "Edit(./notes/**)"] : []), "--permission-mode", "dontAsk", "--strict-mcp-config", "--mcp-config", o.mcpConfig, "--setting-sources", "", "--disable-slash-commands",
        "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--system-prompt-snapshot", "off", "--system-prompt", o.system] };
    case "codex": return { system: false, env: {}, args: ["exec", "-C", o.dir, "--sandbox", "danger-full-access", "--color", "never", ...(o.session ? ["resume"] : []), "--ignore-user-config", "--ignore-rules", ...[...CODEX_OFF.filter((f) => !["shell_tool", "unified_exec", "view_image"].includes(f)), ...CODEX_MIND_OFF].filter((f) => f !== "hooks" || !o.news?.length).flatMap((f) => ["--disable", f]), ...(o.news?.length ? ["--dangerously-bypass-hook-trust", ...o.news] : []),
      "-c", 'approval_policy="never"', "-c", 'web_search="live"', "-c", "project_doc_max_bytes=0", "-c", "agents.enabled=false", "-c", `mcp_servers.doroko.url="${o.bridgeUrl}/mcp"`, "-c", 'mcp_servers.doroko.bearer_token_env_var="DOROKO_BRIDGE_TOKEN"', "-c", 'mcp_servers.doroko.default_tools_approval_mode="approve"',
      ...(o.effort ? ["-c", `model_reasoning_effort=${o.effort}`] : []), ...(o.model ? ["--model", o.model] : []), "--json", "--skip-git-repo-check", ...(o.session ? [o.session] : []), "-"] };
    case "opencode": return { system: true, args: ["run", "--pure", ...(o.session ? ["-s", o.session] : []), "--agent", "doroko-mind", "--format", "json", ...(o.model ? ["--model", o.effort ? `${o.model}#${o.effort}` : o.model] : [])], env: { OPENCODE_ENABLE_EXA: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify({
      share: "disabled", mcp: { doroko: { type: "remote", url: `${o.bridgeUrl}/mcp`, headers: { Authorization: `Bearer ${o.bridgeToken}` }, enabled: true } },
      agent: { "doroko-mind": { mode: "primary", description: "An agent in its own home", prompt: o.system, permission: { "*": "deny", doroko_doroko: "allow", websearch: "allow", webfetch: "allow", bash: "allow", read: "allow", edit: "allow", external_directory: "allow" } } } }) } };
    default: throw new Error("this coding agent cannot run an agent");
  }
}
/**
 * What a tool an agent used is: one of its own, `wrapper`, or one it must not have (it starts agents, or acts beyond its home by design). Codex
 * reaches the bridge from a small script step ("exec", and "wait" for a slow one); some versions report that step as well.
 */
export function toolOf(agent: string, name: string, input: string): "fine" | "wrapper" | "forbidden" {
  if (/^mcp__doroko__doroko$|^doroko_doroko$|mcp_resource|^ToolSearch$|^todo_list$/.test(name) || TOOLS[agent]?.includes(name)) return "fine";
  if (agent === "codex" && name === "tool_call") try { const { tool } = JSON.parse(input); if (tool === "view_image") return "fine"; /* it is left on above: looking at a picture */ if (["exec", "wait"].includes(tool)) return "wrapper"; } catch { /* not that step */ }
  return "forbidden";
}
/** More of Codex that acts, or starts something that could. */
const CODEX_MIND_OFF = ["multi_agent", "browser_use_external", "in_app_local_automation", "worktrees", "workspace_dependencies", "skill_mcp_dependency_install", "tool_suggest", "remote_plugin", "goals", "sleep_tool", "multi_agent_v2"];
