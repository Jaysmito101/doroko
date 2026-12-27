import { describe, expect, test } from "bun:test";
import { antigravityParser, claudeParser, clean, codexParser, opencodeParser, parserFor } from "./agentparse.ts";

const run = (p: (l: string) => any[], lines: unknown[]) => lines.flatMap((l) => p(typeof l === "string" ? l : JSON.stringify(l)));

describe("claude stream-json", () => {
  test("a streamed reply with a tool call", () => {
    const ev = run(claudeParser(), [
      { type: "system", subtype: "init", session_id: "50f96fd2-8b42-40b3-a92e-59d71be304aa" },
      { type: "stream_event", event: { type: "message_start", message: { id: "msg_1" } } },
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me look" } } },
      { type: "assistant", message: { id: "msg_1", content: [{ type: "text", text: "Let me look" }, { type: "tool_use", id: "toolu_1", name: "Glob", input: { pattern: "*.ts" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "a.ts\nb.ts" }] }] } },
      { type: "result", subtype: "success", is_error: false, result: "Let me look" },
    ]);
    expect(ev).toEqual([
      { t: "session", id: "50f96fd2-8b42-40b3-a92e-59d71be304aa" },
      { t: "textstart" }, { t: "text", delta: "Let me look" },
      { t: "tool", id: "toolu_1", name: "Glob", input: '{"pattern":"*.ts"}' },
      { t: "toolres", id: "toolu_1", ok: true, output: "a.ts\nb.ts" },
      { t: "done" },
    ]);
  });
  test("pictures in a tool result come along, from Claude Code, MCP tools and opencode", () => {
    const res = (e: unknown[]) => (e as any[]).find((x) => x.t === "toolres");
    expect(res(run(claudeParser(), [{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }] }] } }]))).toMatchObject({ output: "[image]", images: ["QUJD"] });
    expect(res(run(codexParser(), [{ type: "item.completed", item: { id: "i", type: "mcp_tool_call", server: "s", tool: "shot", status: "completed", result: { content: [{ type: "image", data: "QUJD", mimeType: "image/png" }] } } }]))).toMatchObject({ images: ["QUJD"] });
    expect(res(run(opencodeParser(), [{ type: "tool_use", part: { callID: "c", tool: "read", state: { status: "completed", input: {}, output: "ok", attachments: [{ mime: "image/png", url: "data:image/png;base64,QUJD" }, { url: "https://x/y.png" }] } } }]))).toMatchObject({ images: ["QUJD"] });
  });
  test("without partial messages the complete assistant text is used, once", () => {
    const ev = run(claudeParser(), [
      { type: "assistant", message: { id: "m", content: [{ type: "text", text: "hello" }] } },
      { type: "result", is_error: false, result: "hello" },
    ]);
    expect(ev.filter((e) => e.t === "text")).toEqual([{ t: "text", delta: "hello" }]);
  });
  test("errors and failed tools", () => {
    const ev = run(claudeParser(), [
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "denied" }] } },
      { type: "result", is_error: true, result: "boom" },
    ]);
    expect(ev).toContainEqual({ t: "toolres", id: "t1", ok: false, output: "denied" });
    expect(ev).toContainEqual({ t: "error", text: "boom" });
  });
  test("an error result says why it stopped, from its subtype and error list", () => {
    const run1 = (m: unknown) => claudeParser()(JSON.stringify(m)).filter((e) => e.t === "error");
    expect(run1({ type: "result", subtype: "error_max_turns", is_error: true })).toEqual([{ t: "error", text: "the agent stopped because it reached its turn limit" }]);
    expect(run1({ type: "result", subtype: "error_during_execution", errors: ["API Error: 529 overloaded"] }))
      .toEqual([{ t: "error", text: "the agent's session failed while it was running: API Error: 529 overloaded" }]);
    expect(run1({ type: "result", subtype: "success", is_error: false, result: "ok" })).toEqual([]);
  });
});

describe("codex exec --json", () => {
  test("message, command and noise", () => {
    const ev = run(codexParser(), [
      { type: "thread.started", thread_id: "01a1e809-4fe7-7493-ac4d-373ad7c6feb0" },
      "2026-11-17T05:44:48Z ERROR rmcp::transport::worker: noise that is not json",
      { type: "item.started", item: { id: "item_1", type: "command_execution", command: "ls", status: "in_progress" } },
      { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "ls", aggregated_output: "a\nb", exit_code: 0, status: "completed" } },
      { type: "item.completed", item: { id: "item_2", type: "reasoning", text: "thinking…" } },
      { type: "item.completed", item: { id: "item_3", type: "agent_message", text: "ok" } },
      { type: "turn.completed", usage: {} },
    ]);
    expect(ev).toEqual([
      { t: "session", id: "01a1e809-4fe7-7493-ac4d-373ad7c6feb0" },
      { t: "tool", id: "item_1", name: "shell", input: "ls" },
      { t: "toolres", id: "item_1", ok: true, output: "a\nb" },
      { t: "textstart" }, { t: "text", delta: "ok" },
      { t: "done" },
    ]);
  });
});

describe("opencode run --format json", () => {
  test("text, tool and finish", () => {
    const ev = run(opencodeParser(), [
      { type: "step_start", sessionID: "ses_e17f698b3ffeiCpUOicA0gqb9l", part: { type: "step-start" } },
      { type: "tool_use", sessionID: "ses_e17f698b3ffeiCpUOicA0gqb9l", part: { type: "tool", callID: "call_1", tool: "read", state: { status: "completed", input: { filePath: "a.ts" }, output: "content" } } },
      { type: "text", sessionID: "ses_e17f698b3ffeiCpUOicA0gqb9l", part: { type: "text", text: "ok" } },
      { type: "step_finish", sessionID: "ses_e17f698b3ffeiCpUOicA0gqb9l", part: { type: "step-finish", reason: "stop" } },
    ]);
    expect(ev).toContainEqual({ t: "session", id: "ses_e17f698b3ffeiCpUOicA0gqb9l" });
    expect(ev).toContainEqual({ t: "tool", id: "call_1", name: "read", input: '{"filePath":"a.ts"}' });
    expect(ev).toContainEqual({ t: "toolres", id: "call_1", ok: true, output: "content" });
    expect(ev).toContainEqual({ t: "text", delta: "ok" });
    expect(ev.at(-1)).toEqual({ t: "done" });
  });
});

describe("antigravity stream-json", () => {
  test("deltas, or the final response when there were none", () => {
    expect(run(antigravityParser(), [{ event: "step_update", step_update: { step_type: "agent_response", text_delta: "hi" } }, { event: "result", result: { response: "hi", status: "OK" } }]))
      .toEqual([{ t: "textstart" }, { t: "text", delta: "hi" }, { t: "done" }]);
    expect(run(antigravityParser(), [{ event: "result", result: { response: "only final", status: "OK" } }]))
      .toEqual([{ t: "textstart" }, { t: "text", delta: "only final" }, { t: "done" }]);
  });
});

describe("hardening", () => {
  test("garbage never throws and yields nothing", () => {
    for (const p of [claudeParser(), codexParser(), opencodeParser(), antigravityParser()]) {
      for (const l of ["", "   ", "not json", "{", "[1,2]", "null", '{"type":123}', '{"type":"assistant","message":{"content":"x"}}', '{"type":"user","message":{"content":[null,1]}}'])
        expect(() => p(l)).not.toThrow();
    }
  });
  test("terminal escapes and control characters are removed from everything", () => {
    expect(clean("\x1b[31mred\x1b[0m\x07 ok")).toBe("red ok");
    const ev = run(claudeParser(), [{ type: "assistant", message: { id: "x", content: [{ type: "text", text: "a\x1b]0;title\x07b\x00" }] } }]);
    expect(JSON.stringify(ev)).not.toMatch(/\\u001b|\\u0000|\\u0007/);
  });
  test("ids that could be abused are dropped, long output is cut", () => {
    expect(run(claudeParser(), [{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "../../x y", content: "z" }] } }])).toEqual([]);
    const big = "x".repeat(50_000);
    const ev = run(claudeParser(), [{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: big }] } }]);
    expect((ev[0] as any).output.length).toBeLessThan(4100);
  });
  test("parserFor knows the four agents and nothing else", () => {
    for (const a of ["claude-code", "codex", "opencode", "antigravity"]) expect(parserFor(a)).not.toBeNull();
    expect(parserFor("rm -rf")).toBeNull();
  });
});

describe("usage reported by the agents (real samples)", () => {
  test("claude: result usage and cost, cache writes as input, cache reads apart", () => {
    const ev = run(claudeParser(), [{ type: "result", is_error: false, result: "ok", total_cost_usd: 0.0123, usage: { input_tokens: 2, cache_creation_input_tokens: 9188, cache_read_input_tokens: 11585, output_tokens: 8 } }]);
    expect(ev).toContainEqual({ t: "usage", input: 9190, output: 8, cost: 0.0123, cached: 11585 });
  });
  test("claude: each model call's prompt size is the active context", () => {
    const ev = run(claudeParser(), [{ type: "stream_event", event: { type: "message_start", message: { id: "m1", usage: { input_tokens: 3, cache_creation_input_tokens: 500, cache_read_input_tokens: 90_000, output_tokens: 1 } } } }]);
    expect(ev).toEqual([{ t: "context", tokens: 90_503 }]);
  });
  test("codex: turn.completed usage", () => {
    const ev = run(codexParser(), [{ type: "turn.completed", usage: { input_tokens: 18565, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } }]);
    expect(ev.filter((e) => e.t === "usage")).toEqual([{ t: "usage", input: 18565, output: 5, cost: undefined }]);
    expect(ev.at(-1)).toEqual({ t: "done" });
  });
  test("opencode: step_finish tokens and cost, and only a stop finishes the turn", () => {
    const fin = { type: "step_finish", sessionID: "ses_x", part: { type: "step-finish", reason: "stop", tokens: { total: 9661, input: 9658, output: 3, reasoning: 0, cache: { write: 0, read: 0 } }, cost: 0.000088006 } };
    const ev = run(opencodeParser(), [fin]);
    expect(ev).toContainEqual({ t: "usage", input: 9658, output: 3, cost: 0.000088006 });
    expect(ev.at(-1)).toEqual({ t: "done" });
    const mid = run(opencodeParser(), [{ ...fin, part: { ...fin.part, reason: "tool-calls" } }]);
    expect(mid.some((e) => e.t === "done")).toBe(false);
    expect(mid.some((e) => e.t === "usage")).toBe(true);
  });
  test("nonsense numbers are ignored, and an empty report produces no usage at all", () => {
    const ev = run(claudeParser(), [{ type: "result", is_error: false, result: "x", total_cost_usd: -5, usage: { input_tokens: "lots", output_tokens: null } }]);
    expect(ev.some((e) => e.t === "usage")).toBe(false);
    expect(ev.at(-1)).toEqual({ t: "done" });
    const partial = run(claudeParser(), [{ type: "result", is_error: false, result: "x", total_cost_usd: -5, usage: { input_tokens: 10, output_tokens: 1e15 } }]);
    expect(partial).toContainEqual({ t: "usage", input: 10, output: 0, cost: undefined });
  });
});

describe("tool calls carry everything, for every agent", () => {
  test("codex: an MCP call is named server and tool, with its arguments and its result text", () => {
    const ev = run(codexParser(), [
      { type: "item.started", item: { id: "item_1", type: "mcp_tool_call", server: "doroko", tool: "doroko", arguments: { action: "notify.create" }, status: "in_progress" } },
      { type: "item.completed", item: { id: "item_1", type: "mcp_tool_call", server: "doroko", tool: "doroko", arguments: { action: "notify.create" }, result: { content: [{ type: "text", text: "sent" }] }, status: "completed" } },
    ]);
    expect(ev).toEqual([
      { t: "tool", id: "item_1", name: "mcp__doroko__doroko", input: '{"action":"notify.create"}' },
      { t: "toolres", id: "item_1", ok: true, output: "sent" },
    ]);
  });
  test("codex: a failed MCP call and a non-zero exit are failures; a warning item is an error line, not a tool", () => {
    const ev = run(codexParser(), [
      { type: "item.completed", item: { id: "item_2", type: "mcp_tool_call", server: "s", tool: "t", arguments: {}, error: { message: "boom" }, status: "failed" } },
      { type: "item.completed", item: { id: "item_3", type: "command_execution", command: "npm test", aggregated_output: "1 failing", exit_code: 1, status: "completed" } },
      { type: "item.completed", item: { id: "item_4", type: "error", message: "model fell back" } },
    ]);
    expect(ev.filter((e) => e.t === "toolres").map((e) => [e.id, e.ok, e.output])).toEqual([["item_2", false, "boom"], ["item_3", false, "1 failing"]]);
    expect(ev.some((e) => e.t === "tool" && e.id === "item_4")).toBe(false);
    expect(ev).toContainEqual({ t: "error", text: "model fell back" });
  });
  test("codex: a plan that changes is sent again with its new items; a patch lists what it changed", () => {
    const ev = run(codexParser(), [
      { type: "item.started", item: { id: "item_5", type: "todo_list", items: [{ text: "a", completed: false }] } },
      { type: "item.updated", item: { id: "item_5", type: "todo_list", items: [{ text: "a", completed: true }] } },
      { type: "item.updated", item: { id: "item_5", type: "todo_list", items: [{ text: "a", completed: true }] } },
      { type: "item.completed", item: { id: "item_6", type: "file_change", changes: [{ path: "src/a.ts", kind: "update" }], status: "completed" } },
    ]);
    expect(ev.filter((e) => e.t === "tool" && e.id === "item_5").map((e) => JSON.parse(e.input).items[0].completed)).toEqual([false, true]);
    expect(ev).toContainEqual({ t: "toolres", id: "item_6", ok: true, output: "update src/a.ts" });
  });
  test("opencode: a call whose input arrives after it started is sent again with it", () => {
    const ev = run(opencodeParser(), [
      { type: "tool_use", part: { callID: "c1", tool: "read", state: { status: "pending", input: {} } } },
      { type: "tool_use", part: { callID: "c1", tool: "read", state: { status: "running", input: { filePath: "/w/a.ts" } } } },
      { type: "tool_use", part: { callID: "c1", tool: "read", state: { status: "completed", input: { filePath: "/w/a.ts" }, output: "x" } } },
    ]);
    expect(ev.filter((e) => e.t === "tool").map((e) => e.input)).toEqual(["{}", '{"filePath":"/w/a.ts"}']);
    expect(ev.filter((e) => e.t === "toolres")).toHaveLength(1);
  });
});

test("a long call is kept as whole JSON, with its description; a long edit is cut, never half shown", async () => {
  const { json } = await import("./agentparse.ts"), long = 'echo "a\\b"\n'.repeat(900);
  const kept = json({ command: long, description: "Echo a lot" }, 2000), o = JSON.parse(kept);
  expect(kept.length).toBeLessThanOrEqual(2000); expect(o.description).toBe("Echo a lot"); expect(o.command.startsWith('echo "a\\b"')).toBe(true); expect(o.command.length).toBeGreaterThan(600);
  expect(() => JSON.parse(json({ file_path: "a.ts", old_string: long, new_string: "x" }, 2000))).toThrow();
  expect(json({ a: 1 }, 2000)).toBe('{"a":1}'); expect(json({ list: Array(3000).fill(1) }, 100).length).toBe(101);
});
