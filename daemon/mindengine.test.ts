import { expect, test } from "bun:test";
import { validateRpc } from "../shared/rpc.ts";
import { codexParser } from "./agentparse.ts";
import { canBeMind, claudeShell, mindArgs, toolOf } from "./mindengine.ts";

const opts = { dir: "C:/home/a", model: "m1", session: "s1", system: "SYS", bridgeUrl: "http://127.0.0.1:1", bridgeToken: "TOKEN-SECRET", mcpConfig: "C:/x/mcp.json" };

test("an agent works in its home without a sandbox, with only the tools it is given", () => {
  expect(["claude-code", "codex", "opencode"].every(canBeMind)).toBe(true); expect(canBeMind("antigravity")).toBe(false);
  for (const agent of ["claude-code", "codex", "opencode"]) for (const session of ["s1", undefined]) {
    const { args, env } = mindArgs(agent, { ...opts, session }), line = args.join(" ");
    expect(line).not.toMatch(/skip-permissions|bypass|--auto\b/); expect(line).not.toContain("TOKEN-SECRET");
    if (agent === "claude-code") {
      expect(args).toContain("--strict-mcp-config"); const tools = args[args.indexOf("--tools") + 1]!.split(",");
      expect(tools).toEqual([claudeShell(), "Read", "Write", "Edit", "WebSearch", "WebFetch"]);
      const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--permission-mode")); expect(allowed).toEqual(["mcp__doroko__doroko", ...tools]);
    }
    if (agent === "codex") { expect(args.slice(0, 5)).toEqual(["exec", "-C", "C:/home/a", "--sandbox", "danger-full-access"]); expect(line).toContain("--ignore-user-config"); expect(args).not.toContain("shell_tool"); expect(args).toContain("multi_agent"); }
    if (agent === "opencode") expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).agent["doroko-mind"].permission).toMatchObject({ "*": "deny", bash: "allow", edit: "allow", external_directory: "allow" }); if (agent === "opencode") expect(env.OPENCODE_CONFIG_CONTENT).not.toContain("grep");
  }
  expect(mindArgs("claude-code", { ...opts, keepNotes: true }).args).toContain("Edit(./notes/**)"); expect(mindArgs("claude-code", opts).args).not.toContain("Edit(./notes/**)");
  expect(() => mindArgs("antigravity", opts)).toThrow();
});

test("Claude Code gets one shell: Bash, or PowerShell on a Windows device without Git's", () => {
  expect(claudeShell(false, null, undefined)).toBe("Bash"); expect(claudeShell(true, null, import.meta.path)).toBe("Bash");
  const had = process.env.ProgramFiles; process.env.ProgramFiles = "Z:/none"; try { expect(claudeShell(true, "Z:/none/cmd/git.exe", undefined)).toBe("PowerShell"); } finally { if (had === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = had; }
});

test("the calls that control agents take only what they should", () => {
  const id = "0".repeat(16), v = validateRpc as any;
  expect(v("desk.start", { persona: id, agent: "codex" })).toMatchObject({ persona: id, agent: "codex" });
  expect(v("desk.start", { persona: id, agent: "bash" })).toBeNull(); expect(v("desk.start", { persona: "../x", agent: "codex" })).toBeNull();
  expect(v("desk.set", { persona: id, speak: 2 })).toMatchObject({ speak: 2 }); expect(v("desk.set", { persona: id, speak: 9 })).toBeNull();
  expect(v("chat.stopTurn", { thread: id, turn: "a".repeat(12) })).toEqual({ thread: id, turn: "a".repeat(12) });
  expect(v("chat.stopTurn", { thread: id, turn: "../x" })).toBeNull();
  expect(v("desk.room.put", { persona: id, path: "notes/character.md", offset: 0, data: "YQ==", last: true, was: 12.5 })).toMatchObject({ was: 12.5 }); expect(v("desk.room.put", { persona: id, path: "a.md", offset: 0, data: "YQ==", last: true, was: "x" })).toBeNull();
  expect(v("chat.agentsOut", { thread: id, out: "yes" })).toBeNull();
});

test("Codex's script step around a bridge call is let through; a tool that starts agents or reaches further is not", () => {
  const seen = (item: object) => { const e = codexParser()(JSON.stringify({ type: "item.completed", item: { id: "i1", status: "completed", ...item } })).find((x) => x.t === "tool") as any; return toolOf("codex", e.name, e.input); };
  expect(seen({ type: "tool_call", tool: "exec" })).toBe("wrapper"); expect(seen({ type: "tool_call", tool: "wait" })).toBe("wrapper");
  expect(seen({ type: "mcp_tool_call", server: "doroko", tool: "doroko", arguments: {} })).toBe("fine");
  expect(seen({ type: "tool_call", tool: "view_image" })).toBe("fine"); expect(toolOf("claude-code", "tool_call", '{"tool":"view_image"}')).toBe("forbidden");
  for (const bad of [{ type: "tool_call", tool: "exec_command" }, { type: "tool_call", tool: "apply_patch" }, { type: "tool_call" }, { type: "mcp_tool_call", server: "other", tool: "doroko" }]) expect(seen(bad)).toBe("forbidden");
  expect(toolOf("claude-code", "tool_call", '{"tool":"exec"}')).toBe("forbidden"); expect(toolOf("claude-code", "Task", "{}")).toBe("forbidden"); expect(toolOf("claude-code", "Bash", "{}")).toBe("fine"); expect(toolOf("opencode", "task", "{}")).toBe("forbidden");
  expect(seen({ type: "command_execution", command: "ls" })).toBe("fine"); expect(seen({ type: "file_change", changes: [{ path: "a", kind: "add" }] })).toBe("fine");
  expect(toolOf("claude-code", "mcp__doroko__doroko", "{}")).toBe("fine"); expect(toolOf("opencode", "doroko_doroko", "{}")).toBe("fine");
});

test("Codex runs hooks only when it is to hear news while it works", () => {
  const plain = mindArgs("codex", opts).args.join(" "), hears = mindArgs("codex", { ...opts, news: ["-c", "hooks.PreToolUse=[]"] }).args.join(" ");
  expect(plain).toContain("--disable hooks"); expect(plain).not.toContain("hooks.PreToolUse");
  expect(hears).not.toContain("--disable hooks"); expect(hears).toContain("-c hooks.PreToolUse=[]"); expect(mindArgs("codex", { ...opts, news: [] }).args.join(" ")).toBe(plain);
});
