import { CODEX_OFF } from "./personaengine.ts";

/**
 * How an agent (a personality with a session of its own) runs: a lasting conversation with one tool, Doroko's bridge, and nothing else. It
 * cannot read or write files or run anything; work is done by helpers it asks for through the bridge, which itself only offers it what
 * registry.ts lists for a mind. This is enforced by the CLI's own switches, never by asking the model.
 *
 * Only CLIs whose lock was tried against the real program are listed. Antigravity is not: it has no per-session way to be given the bridge
 * once its own tools are off, and no rule that turns its web tool off.
 */
export const MIND_AGENTS = ["claude-code", "codex", "opencode"] as const;
export const canBeMind = (agent: string) => (MIND_AGENTS as readonly string[]).includes(agent);

export type MindArgs = { model?: string; effort?: string; session?: string; system: string; bridgeUrl: string; bridgeToken: string; mcpConfig?: string };
/** The command line and settings for one reply. The message goes on stdin. */
export function mindArgs(agent: string, o: MindArgs): { args: string[]; env: Record<string, string>; /** The CLI takes our instructions apart from the message. */ system: boolean } {
  switch (agent) {
    case "claude-code":
      if (!o.mcpConfig) throw new Error("the bridge is needed to run an agent");
      return { system: true, env: {}, args: ["-p", ...(o.session ? ["--resume", o.session] : []), ...(o.model ? ["--model", o.model] : []), ...(o.effort ? ["--effort", o.effort] : []),
        "--tools", "", "--allowedTools", "mcp__doroko__doroko", "--permission-mode", "dontAsk", "--strict-mcp-config", "--mcp-config", o.mcpConfig, "--setting-sources", "", "--disable-slash-commands",
        "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--system-prompt-snapshot", "off", "--system-prompt", o.system] };
    case "codex": return { system: false, env: {}, args: ["exec", "--sandbox", "read-only", "--color", "never", ...(o.session ? ["resume"] : []), "--ignore-user-config", "--ignore-rules", ...[...CODEX_OFF, ...CODEX_MIND_OFF].flatMap((f) => ["--disable", f]),
      "-c", 'approval_policy="never"', "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", "-c", "agents.enabled=false", "-c", `mcp_servers.doroko.url="${o.bridgeUrl}/mcp"`, "-c", 'mcp_servers.doroko.bearer_token_env_var="DOROKO_BRIDGE_TOKEN"', "-c", 'mcp_servers.doroko.default_tools_approval_mode="approve"',
      ...(o.effort ? ["-c", `model_reasoning_effort=${o.effort}`] : []), ...(o.model ? ["--model", o.model] : []), "--json", "--skip-git-repo-check", ...(o.session ? [o.session] : []), "-"] };
    case "opencode": return { system: true, args: ["run", "--pure", ...(o.session ? ["-s", o.session] : []), "--agent", "doroko-mind", "--format", "json", ...(o.model ? ["--model", o.effort ? `${o.model}#${o.effort}` : o.model] : [])], env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({
      share: "disabled", mcp: { doroko: { type: "remote", url: `${o.bridgeUrl}/mcp`, headers: { Authorization: `Bearer ${o.bridgeToken}` }, enabled: true } },
      agent: { "doroko-mind": { mode: "primary", description: "An agent that works through helpers", prompt: o.system, permission: { "*": "deny", doroko_doroko: "allow" } } } }) } };
    default: throw new Error("this coding agent cannot be locked down, so it cannot run an agent");
  }
}
/**
 * What a tool an agent used is: the bridge or something harmless, `wrapper`, or one it must not have. Codex reaches the bridge from a small
 * script step ("exec", and "wait" for a slow one); some versions report that step as well. It does nothing by itself: what it calls is
 * reported on its own and judged here too, and the sandbox stays read-only.
 */
export function toolOf(agent: string, name: string, input: string): "fine" | "wrapper" | "forbidden" {
  if (/^mcp__doroko__doroko$|^doroko_doroko$|mcp_resource|^ToolSearch$|^todo_list$/.test(name)) return "fine";
  if (agent === "codex" && name === "tool_call") try { if (["exec", "wait"].includes(JSON.parse(input).tool)) return "wrapper"; } catch { /* not that step */ }
  return "forbidden";
}
/** More of Codex that acts, or starts something that could. */
const CODEX_MIND_OFF = ["multi_agent", "browser_use_external", "in_app_local_automation", "worktrees", "workspace_dependencies", "skill_mcp_dependency_install", "tool_suggest", "remote_plugin", "goals", "sleep_tool", "multi_agent_v2"];
