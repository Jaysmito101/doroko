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
    if (agent === "claude-code") { expect(args[args.indexOf("--tools") + 1]).toBe("WebSearch"); expect(args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--permission-mode"))).toEqual(["mcp__doroko__doroko", "WebSearch"]); expect(line).not.toContain("WebFetch"); expect(args).toContain("--strict-mcp-config"); }
    if (agent === "codex") { expect(line).toContain("read-only"); expect(line).toContain("--ignore-user-config"); expect(line).toContain("shell_tool"); }
    if (agent === "opencode") expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).agent["doroko-mind"].permission).toEqual({ "*": "deny", doroko_doroko: "allow", websearch: "allow" });
  }
  expect(() => mindArgs("antigravity", opts as any)).toThrow();
});

test("Claude Code works in the agent's own folder and nowhere else", () => {
  const line = (room: object) => mindArgs("claude-code", { ...opts, room }).args, args = line({}), tools = args[args.indexOf("--tools") + 1]!.split(",");
  expect(tools.sort()).toEqual(["Edit", "Glob", "Grep", "Read", "WebSearch", "Write"]); expect(args).toContain("--restricted"); expect(args).toContain("Edit(./**/CLAUDE.md)"); expect(args).not.toContain("Edit(./notes/**)");
  expect(line({ keepNotes: true })).toContain("Edit(./notes/**)"); expect(line({ full: true })[args.indexOf("--tools") + 1]).not.toContain("Write");
  const root = process.platform === "win32" ? "C:\\r\\a" : "/r/a", of = (name: string, i: object, room: string | undefined = root, agent = "claude-code") => toolOf(agent, name, JSON.stringify(i), room);
  expect(of("Read", { file_path: "notes/x.md" })).toBe("fine"); expect(of("Grep", { pattern: "a" })).toBe("fine"); expect(of("Write", { file_path: `${root}/b.md` })).toBe("fine");
  for (const bad of [{ file_path: "../b/x" }, { file_path: `${root}b/x` }, { file_path: "/etc/passwd" }, { path: ".." }]) expect(of("Read", bad)).toBe("forbidden");
  expect(of("Glob", { pattern: "../**" })).toBe("forbidden"); expect(of("Read", { file_path: "x" }, root, "codex")).toBe("forbidden"); expect(toolOf("claude-code", "Read", '{"file_path":"x"}')).toBe("forbidden");
  expect(toolOf("claude-code", "WebFetch", "{}", root)).toBe("forbidden"); for (const [a, n] of [["claude-code", "WebSearch"], ["codex", "web_search"], ["opencode", "websearch"]]) expect(toolOf(a!, n!, "{}")).toBe("fine");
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

test("Codex's script step around a bridge call is let through; a tool of its own is not", () => {
  const seen = (item: object) => { const e = codexParser()(JSON.stringify({ type: "item.completed", item: { id: "i1", status: "completed", ...item } })).find((x) => x.t === "tool") as any; return toolOf("codex", e.name, e.input); };
  expect(seen({ type: "tool_call", tool: "exec" })).toBe("wrapper"); expect(seen({ type: "tool_call", tool: "wait" })).toBe("wrapper");
  expect(seen({ type: "mcp_tool_call", server: "doroko", tool: "doroko", arguments: {} })).toBe("fine");
  for (const bad of [{ type: "tool_call", tool: "exec_command" }, { type: "tool_call", tool: "apply_patch" }, { type: "tool_call" }, { type: "command_execution", command: "ls doroko" }, { type: "file_change", changes: [{ path: "doroko", kind: "add" }] }, { type: "mcp_tool_call", server: "other", tool: "doroko" }]) expect(seen(bad)).toBe("forbidden");
  expect(toolOf("claude-code", "tool_call", '{"tool":"exec"}')).toBe("forbidden"); expect(toolOf("claude-code", "Bash", "{}")).toBe("forbidden");
  expect(toolOf("claude-code", "mcp__doroko__doroko", "{}")).toBe("fine"); expect(toolOf("opencode", "doroko_doroko", "{}")).toBe("fine");
});
