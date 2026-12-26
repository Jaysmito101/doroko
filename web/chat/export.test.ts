import { describe, expect, test } from "bun:test";
import type { Turn } from "../../shared/agentchat.ts";
import { conversationMarkdown } from "./export.ts";

const turn = (over: Partial<Turn> = {}): Turn => ({ id: "t", prompt: "Explain auth", attachments: [], startedAt: 1, endedAt: 2, state: "done", rev: 1, blocks: [], ...over });
const summary = (i: string) => { try { return String(JSON.parse(i).pattern ?? ""); } catch { return ""; } };

describe("conversation export", () => {
  test("prompts, replies, and a one-line note per tool call", () => {
    const md = conversationMarkdown("Auth", "Claude Code", [turn({ blocks: [
      { k: "text", text: "Looking." },
      { k: "tool", id: "1", name: "Glob", input: JSON.stringify({ pattern: "*.ts" }), status: "ok", output: "SECRET FILE LISTING a.ts b.ts" },
      { k: "text", text: "It lives in `auth.ts`." },
    ] })], summary);
    expect(md).toContain("# Auth");
    expect(md).toContain("_Claude Code, 1 message_");
    expect(md).toContain("## You\n\nExplain auth");
    expect(md).toContain("> Tool: Glob *.ts");
    expect(md).toContain("It lives in `auth.ts`.");
    expect(md).not.toContain("SECRET FILE LISTING"); // tool output is never exported
  });
  test("attachments, failures, errors and stopped turns are noted", () => {
    const md = conversationMarkdown("T", "Codex", [
      turn({ attachments: [{ id: "a", name: "image-1.png", mime: "image/png", size: 5 }], blocks: [{ k: "tool", id: "1", name: "shell", input: "x", status: "error", output: "boom" }, { k: "error", text: "it broke" }], state: "error" }),
      turn({ prompt: "again", state: "stopped", blocks: [] }),
    ], summary);
    expect(md).toContain("_Attached: image-1.png_");
    expect(md).toContain("(failed)");
    expect(md).toContain("> Error: it broke");
    expect(md).toContain("_Stopped._");
    expect(md).toContain("2 messages");
  });
  test("no runs of blank lines, always ends with one newline", () => {
    const md = conversationMarkdown("T", "A", [turn({ blocks: [{ k: "text", text: "a" }, { k: "text", text: "  " }, { k: "text", text: "b" }] })], summary);
    expect(md).not.toMatch(/\n{3,}/);
    expect(md.endsWith("\n") && !md.endsWith("\n\n")).toBe(true);
  });
});

test("a message only for tagged personalities shows as yours, with no empty agent reply, and is not the last reply", async () => {
  const { lastReplied } = await import("../../shared/agentchat.ts"), { transcriptMarkdown } = await import("../../shared/transcript.ts");
  const turn = (id: string, prompt: string, over: any = {}) => ({ id, prompt, attachments: [], startedAt: 1, endedAt: 2, state: "done", blocks: [], rev: 1, ...over }) as any;
  const turns = [turn("a", "start", { blocks: [{ k: "text", text: "ok" }] }), turn("b", "@Ada hi", { via: "call" })];
  for (const md of [conversationMarkdown("T", "Claude", turns, () => ""), transcriptMarkdown({ title: "T", agent: "Claude" }, turns)]) {
    expect(md).toContain("@Ada hi"); expect(md).toContain("Answered in a side thread"); expect(md.match(/## Agent/g)).toHaveLength(1);
  }
  expect(lastReplied(turns)?.id).toBe("a");
});
