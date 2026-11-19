import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContinuousProposal } from "../shared/continuous.ts";
import * as history from "./patchhistory.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-history-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const PID = "0123456789abcdef";

const proposal = (over: Partial<ContinuousProposal> = {}): ContinuousProposal => ({
  id: PID, iteration: 1, baseCommit: "a".repeat(40), title: "t", state: "reworking", revisions: [], activity: [], createdAt: 1, updatedAt: 1, ...over,
});

test("a session's complete output, a readable log and how it ended are kept", () => {
  const dir = history.historyDir(join(tmp, "task1"), PID);
  const s = new history.SessionRecorder(dir, "first attempt");
  s.stdout('{"type":"assistant","message":"FOUND-THE-BUG-IN parse.ts:42"}\n');
  s.stderr("warning: something\n");
  s.event({ t: "text", delta: "The bug is in " }); s.event({ t: "text", delta: "parse.ts." });
  s.event({ t: "tool", id: "1", name: "Bash", input: "bun test ```tricky```" });
  s.event({ t: "toolres", id: "1", ok: false, output: "1 fail" });
  s.event({ t: "session", id: "sess-1" });
  s.close("failed temporarily");
  expect(s.n).toBe(1);
  expect(readFileSync(join(dir, "sessions", "001.jsonl"), "utf8")).toContain("FOUND-THE-BUG-IN parse.ts:42");
  expect(readFileSync(join(dir, "sessions", "001.err.log"), "utf8")).toContain("warning");
  const md = readFileSync(join(dir, "sessions", "001.md"), "utf8");
  expect(md).toContain("The bug is in parse.ts.");
  expect(md).toContain("````\nbun test ```tricky```\n````"); // the fence is longer than any backticks inside
  expect(md).toContain("failed temporarily");
  expect(history.readIndex(dir)).toMatchObject([{ n: 1, kind: "first attempt", outcome: "failed temporarily", sessionId: "sess-1" }]);
  expect(new history.SessionRecorder(dir, "retry 1").n).toBe(2);
});

test("unfinished changes of any size are kept, and an empty diff clears them", () => {
  const dir = history.historyDir(join(tmp, "task2"), PID);
  const big = "diff --git a/x b/x\n" + "+".repeat(1023).concat("\n").repeat(12 * 1024); // 12 MiB: well past any old limit
  writeFileSync(history.partialDraftPath(dir), big);
  expect(history.savePartial(dir, 3)).toBe(true);
  expect(readFileSync(history.partialPath(dir), "utf8").length).toBe(big.length);
  expect(history.partialSession(dir)).toBe(3);
  writeFileSync(history.partialDraftPath(dir), "");
  expect(history.savePartial(dir, 4)).toBe(false);
  expect(existsSync(history.partialPath(dir))).toBe(false);
});

test("transcripts are not capped", () => {
  const dir = history.historyDir(join(tmp, "task5"), PID);
  const s = new history.SessionRecorder(dir, "long session");
  const line = JSON.stringify({ type: "user", content: "x".repeat(1024 * 1024) }) + "\n";
  for (let i = 0; i < 300; i++) s.stdout(line); // 300 MiB, past the old 256 MiB cut-off
  s.close("done");
  expect(statSync(join(dir, "sessions", "001.jsonl")).size).toBe(line.length * 300);
});

test("the next session continues the newest provider session, and an option-like id is never passed on", () => {
  const dir = history.historyDir(join(tmp, "task6"), PID);
  const a = new history.SessionRecorder(dir, "first"); a.event({ t: "session", id: "11111111-aaaa" }); a.event({ t: "tool", id: "t", name: "Bash", input: "ls" }); a.close("failed");
  const b = new history.SessionRecorder(dir, "retry"); b.close("failed before starting"); // reported no id
  expect(history.lastSessionId(dir)).toBe("11111111-aaaa");
  expect(history.readIndex(dir).map((item) => item.worked)).toEqual([true, false]);
  const c = new history.SessionRecorder(dir, "rework"); c.event({ t: "session", id: "--dangerous" }); c.close("x");
  expect(history.lastSessionId(dir)).toBe("11111111-aaaa");
  expect(history.SESSION_ID.test("ses_01JABCdef")).toBe(true);
  expect(history.SESSION_ID.test("-c")).toBe(false);
});

test("the worktree copy has every revision, its review, the transcripts and a README saying to build on them", () => {
  const taskDir = join(tmp, "task3"), dir = history.historyDir(taskDir, PID);
  const s = new history.SessionRecorder(dir, "first attempt"); s.stdout("{\"x\":\"DISCOVERY\"}\n"); s.close("delivered revision 1 for review");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, `${PID}-aaaaaaaaaaaaaaaa.svg`), "<svg/>");
  const p = proposal({ revisions: [{ revision: 1, createdAt: 1, diff: "diff --git a/f b/f\n", files: ["f"], codeLines: 1, withinLimit: true, summary: "1 file.", explanation: "# Fix f", feedback: "General review feedback:\nUse a map instead",
    attachments: [{ id: "aaaaaaaaaaaaaaaa", name: "../../evil.svg", mime: "image/svg+xml", size: 6, kind: "image", storageName: `${PID}-aaaaaaaaaaaaaaaa.svg` }, { id: "bbbbbbbbbbbbbbbb", name: "x.png", mime: "image/png", size: 1, kind: "image", storageName: "../../outside.png" }] }] });
  const target = join(tmp, "wt", history.worktreeHistoryName(PID));
  history.writeWorktreeHistory(target, dir, p, { prompt: "Fix things", partialRestored: 1 }, (a) => history.storedAttachment(taskDir, PID, a, a.mime === "image/svg+xml" ? ".svg" : ".png"));
  const readme = readFileSync(join(target, "README.md"), "utf8");
  expect(readme).toMatch(/Do not repeat investigation/);
  expect(readme).toMatch(/Unfinished changes/);
  expect(readme).toContain("Session 1, first attempt");
  expect(readFileSync(join(target, "revision-1", "patch.diff"), "utf8")).toContain("diff --git");
  expect(readFileSync(join(target, "revision-1", "explanation.md"), "utf8")).toContain("# Fix f");
  expect(readFileSync(join(target, "revision-1", "feedback.md"), "utf8")).toContain("Use a map instead");
  expect(readFileSync(join(target, "sessions", "001.jsonl"), "utf8")).toContain("DISCOVERY");
  expect(readdirSync(join(target, "revision-1", "attachments"))).toEqual(["aaaaaa-__.._evil.svg"]); // a hostile name stays inside the folder
  expect(existsSync(join(tmp, "evil.svg")) || existsSync(join(tmp, "wt", "evil.svg"))).toBe(false);
  expect(existsSync(join(target, "revision-1", "attachments", "bbbbbb-x.png"))).toBe(false); // a storage name pointing outside the run's folder is refused
  expect(() => history.writeWorktreeHistory(target, dir, p, {}, () => undefined)).toThrow(/already exists/);
});

test("nothing earlier means no history folder", () => {
  const dir = history.historyDir(join(tmp, "task4"), PID);
  expect(history.hasHistory(dir, proposal())).toBe(false);
  expect(() => history.historyDir(tmp, "../x")).toThrow();
});
