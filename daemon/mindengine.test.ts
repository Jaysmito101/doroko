import { expect, test } from "bun:test";
import { validateRpc } from "../shared/rpc.ts";
import { codexParser } from "./agentparse.ts";
import { canBeMind, mindArgs, toolOf } from "./mindengine.ts";

const opts = { model: "m1", session: "s1", system: "SYS", bridgeUrl: "http://127.0.0.1:1", bridgeToken: "TOKEN-SECRET", mcpConfig: "C:/x/mcp.json" };

test("an agent's session is started without any way to touch files or run things", () => {
  expect(["claude-code", "codex", "opencode"].every(canBeMind)).toBe(true); expect(canBeMind("antigravity")).toBe(false);
  for (const agent of ["claude-code", "codex", "opencode"]) for (const session of ["s1", undefined]) {
    const { args, env } = mindArgs(agent, { ...opts, session } as any) as any, line = args.join(" ");
    expect(line).not.toMatch(/skip-permissions|bypass|danger|full-access|workspace-write|--auto\b/);
    expect(line).not.toContain("TOKEN-SECRET");
    if (agent === "claude-code") { expect(args[args.indexOf("--tools") + 1]).toBe(""); expect(args[args.indexOf("--allowedTools") + 1]).toBe("mcp__doroko__doroko"); expect(args).toContain("--strict-mcp-config"); }
    if (agent === "codex") { expect(line).toContain("read-only"); expect(line).toContain("--ignore-user-config"); expect(line).toContain("shell_tool"); }
    if (agent === "opencode") expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).agent["doroko-mind"].permission).toEqual({ "*": "deny", doroko_doroko: "allow" });
  }
  expect(() => mindArgs("antigravity", opts as any)).toThrow();
});

test("the calls that control agents take only what they should", () => {
  const id = "0".repeat(16), v = validateRpc as any;
  expect(v("desk.start", { persona: id, agent: "codex" })).toMatchObject({ persona: id, agent: "codex" });
  expect(v("desk.start", { persona: id, agent: "bash" })).toBeNull(); expect(v("desk.start", { persona: "../x", agent: "codex" })).toBeNull();
  expect(v("desk.set", { persona: id, speak: 2 })).toMatchObject({ speak: 2 }); expect(v("desk.set", { persona: id, speak: 9 })).toBeNull();
  expect(v("chat.stopTurn", { thread: id, turn: "a".repeat(12) })).toEqual({ thread: id, turn: "a".repeat(12) });
  expect(v("chat.stopTurn", { thread: id, turn: "../x" })).toBeNull();
  expect(v("chat.agentsOut", { thread: id, out: "yes" })).toBeNull();
});

test("Codex's script step around a bridge call is let through; a tool of its own is not", () => {
  const seen = (item: object) => { const e = codexParser()(JSON.stringify({ type: "item.completed", item: { id: "i1", status: "completed", ...item } })).find((x) => x.t === "tool") as any; return toolOf("codex", e.name, e.input); };
  expect(seen({ type: "tool_call", tool: "exec" })).toBe("wrapper"); expect(seen({ type: "tool_call", tool: "wait" })).toBe("wrapper");
  expect(seen({ type: "mcp_tool_call", server: "doroko", tool: "doroko", arguments: {} })).toBe("fine");
  for (const bad of [{ type: "tool_call", tool: "exec_command" }, { type: "tool_call", tool: "apply_patch" }, { type: "tool_call" }, { type: "command_execution", command: "ls doroko" }, { type: "file_change", changes: [{ path: "doroko", kind: "add" }] }, { type: "web_search", query: "doroko" }, { type: "mcp_tool_call", server: "other", tool: "doroko" }]) expect(seen(bad)).toBe("forbidden");
  expect(toolOf("claude-code", "tool_call", '{"tool":"exec"}')).toBe("forbidden"); expect(toolOf("claude-code", "Bash", "{}")).toBe("forbidden");
  expect(toolOf("claude-code", "mcp__doroko__doroko", "{}")).toBe("fine"); expect(toolOf("opencode", "doroko_doroko", "{}")).toBe("fine");
});
