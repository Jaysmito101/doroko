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
