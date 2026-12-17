import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "doroko-native-"));
process.env.CLAUDE_CONFIG_DIR = home;
const { listClaude, readClaude, isSessionId } = await import("./nativechats.ts");
afterAll(() => rmSync(home, { recursive: true, force: true }));

const WS = join(tmpdir(), "my app"), A = "11111111-2222-3333-4444-555555555555", B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const folder = join(home, "projects", WS.replace(/[^A-Za-z0-9]/g, "-"));
mkdirSync(folder, { recursive: true });
const line = (o: unknown) => JSON.stringify(o);
const u = (content: unknown, t: string, extra: object = {}) => line({ type: "user", timestamp: t, cwd: WS, sessionId: A, isSidechain: false, message: { role: "user", content }, ...extra });
const a = (content: unknown[], t: string) => line({ type: "assistant", timestamp: t, cwd: WS, isSidechain: false, message: { role: "assistant", model: "claude-sonnet-5-5", content } });
writeFileSync(join(folder, A + ".jsonl"), [
  line({ type: "session-owner", sessionId: A }),
  u("<command-name>/model</command-name>", "2026-01-01T10:00:00Z"),
  u("Fix the login bug\nit crashes", "2026-01-01T10:00:01Z"),
  a([{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text: "Looking." }, { type: "tool_use", id: "t1", name: "Grep", input: { pattern: "login" } }], "2026-01-01T10:00:05Z"),
  u([{ type: "tool_result", tool_use_id: "t1", content: "src/login.ts:4" }], "2026-01-01T10:00:06Z"),
  u("meta note", "2026-01-01T10:00:06Z", { isMeta: true }),
  a([{ type: "tool_use", id: "t2", name: "Edit", input: {} }], "2026-01-01T10:00:07Z"),
  u([{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "boom" }], is_error: true }], "2026-01-01T10:00:08Z"),
  a([{ type: "text", text: "Fixed." }], "2026-01-01T10:00:09Z"),
  line({ type: "assistant", isSidechain: true, timestamp: "2026-01-01T10:00:09Z", message: { role: "assistant", content: [{ type: "text", text: "sub-agent chatter" }] } }),
  u("Thanks, now add a test", "2026-01-01T10:05:00Z"),
  a([{ type: "text", text: "Done." }], "2026-01-01T10:05:09Z"),
].join("\n"));
writeFileSync(join(folder, B + ".jsonl"), line({ type: "queue-operation", operation: "enqueue" }) + "\n"); // nothing typed: not listed
writeFileSync(join(folder, "notes.jsonl"), "{}\n"); // not a session id

describe("Claude Code sessions", () => {
  test("lists only real sessions of this folder, titled by the first thing typed", () => {
    const l = listClaude(WS);
    expect(l.map((s) => s.id)).toEqual([A]);
    expect(l[0]).toMatchObject({ title: "Fix the login bug", size: expect.any(Number) });
    expect(listClaude(join(tmpdir(), "elsewhere"))).toEqual([]);
  });
  test("becomes turns: prompts, text, tools with their results and errors; no thinking, meta or sub-agent lines", () => {
    const c = readClaude(WS, A);
    expect(c.model).toBe("claude-sonnet-5-5");
    expect(c.turns.map((t) => t.prompt)).toEqual(["Fix the login bug\nit crashes", "Thanks, now add a test"]);
    const blocks = c.turns[0]!.blocks;
    expect(blocks.map((b) => b.k)).toEqual(["text", "tool", "tool", "text"]);
    expect(blocks[1]).toMatchObject({ name: "Grep", input: '{"pattern":"login"}', output: "src/login.ts:4", status: "ok" });
    expect(blocks[2]).toMatchObject({ name: "Edit", output: "boom", status: "error" });
    expect(JSON.stringify(c)).not.toContain("sub-agent");
    expect(c.turns[1]!.blocks).toEqual([{ k: "text", text: "Done." }]);
    expect(c.turns.every((t) => t.state === "done" && t.endedAt >= t.startedAt)).toBe(true);
  });
  test("refuses anything that is not a session id or not in this workspace's folder", () => {
    expect(isSessionId("../../x")).toBe(false);
    expect(() => readClaude(WS, "../../etc/passwd")).toThrow();
    expect(() => readClaude(join(tmpdir(), "elsewhere"), A)).toThrow(/no longer there/);
    expect(() => readClaude(WS, B)).toThrow(/no conversation/);
  });
});
