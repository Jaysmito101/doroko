import { expect, test } from "bun:test";
import type { Block } from "../../shared/agentchat.ts";
import { type Step, bareCommand, changedFiles, describe as say, duration, editDiff, filesOf, foldWork, kindOf, partsOf, relative, summarize } from "./activity.ts";
import { groupThreads, withOpenSide } from "./threads.ts";

let id = 0;
const step = (name: string, input: unknown, status: Step["status"] = "ok"): Step => ({ k: "tool", id: String(++id), name, input: typeof input === "string" ? input : JSON.stringify(input), status, output: "" });
const text = (t: string): Block => ({ k: "text", text: t });

test("tool names from every CLI map to a kind", () => {
  const of: [string, string][] = [["Read", "read"], ["view_file", "read"], ["Grep", "search"], ["list_dir", "search"], ["Edit", "edit"], ["file_change", "edit"], ["search_replace", "edit"], ["Bash", "run"], ["command_execution", "run"],
    ["WebSearch", "web"], ["read_url_content", "web"], ["TodoWrite", "plan"], ["Task", "agent"], ["mcp__db__read_rows", "tool"], ["something", "tool"]];
  expect(of.map(([n]) => [n, kindOf(n)] as [string, string])).toEqual(of);
});

test("a step reads as a sentence, with paths from the workspace and commands without their shell", () => {
  const root = "C:\\work\\app";
  expect(say(step("Read", { file_path: "C:\\work\\app\\src\\a.ts" }), root)).toMatchObject({ verb: "Read", target: "src/a.ts" });
  expect(say(step("Bash", { command: "bun test\nbun run build" }, "running"))).toMatchObject({ verb: "Running", target: "bun test", full: "bun test\nbun run build" });
  expect(say(step("command_execution", "/bin/bash -lc 'ls -la'"))).toMatchObject({ target: "ls -la" });
  expect(bareCommand('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Get-Date"')).toBe("Get-Date");
  expect(bareCommand("git commit -c x")).toBe("git commit -c x");
  expect(say(step("mcp__doroko__doroko_notify", { title: "Done" }))).toMatchObject({ kind: "tool", verb: "Notify" });
  expect(relative("/other/a.ts", "/work")).toBe("/other/a.ts");
});

test("files are found in patches and in input that was cut short", () => {
  expect(filesOf(step("file_change", { changes: [{ path: "a.ts", kind: "update" }, { path: "b.ts" }] }))).toEqual(["a.ts", "b.ts"]);
  expect(filesOf(step("Write", '{"file_path":"src/long \\"x\\".ts","content":"aaaa…'))).toEqual(['src/long "x".ts']);
  expect(filesOf(step("Edit", "{broken"))).toEqual([]);
});

test("a summary counts files once and keeps one order", () => {
  const s = [step("Bash", { command: "x" }), step("Read", { file_path: "a" }), step("Read", { file_path: "a" }), step("Read", { file_path: "b" }), step("Grep", { pattern: "q" }), step("Grep", { pattern: "r" }), step("Edit", { file_path: "a" })];
  expect(summarize(s)).toBe("Read 2 files, searched twice, edited 1 file, ran 1 command");
  expect(changedFiles([...s, step("Edit", { file_path: "bad" }, "error"), step("Write", { file_path: "c" })])).toEqual(["a", "c"]);
});

test("the hook trust warning appears once per reply and genuine errors stay errors", () => {
  const warning: Block = { k: "error", text: "`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation." };
  const failure: Block = { k: "error", text: "Unknown option: --dangerously-bypass-hook-trust" };
  const parts = partsOf([warning, warning, text("Working."), failure]);
  expect(parts).toHaveLength(3);
  expect(parts[0]).toMatchObject({ t: "block", b: { k: "notice", level: "warn" } });
  expect(parts[1]).toMatchObject({ t: "text", text: "Working." });
  expect(parts[2]).toMatchObject({ t: "block", b: failure });
  expect(partsOf([warning])).toEqual([parts[0]!]);
});

test("finished work folds away; the answer, questions and errors do not", () => {
  const ask: Block = { k: "ask", id: "q", question: "?", options: [], allowText: true, state: "answered", answer: "y", at: 0 };
  const blocks = [text("Looking."), step("Read", {}), step("Read", {}), ask, text("Now editing."), step("Edit", {}), text("All done.")];
  const f = foldWork(partsOf(blocks));
  expect(f.steps).toHaveLength(3);
  expect(f.work.map((p) => p.t)).toEqual(["text", "steps", "text", "steps"]);
  expect(f.shown.map((p) => (p.t === "text" ? p.text : p.t))).toEqual(["block", "All done."]);
  expect(foldWork(partsOf(blocks.slice(0, 6))).work).toEqual([]); // stopped before an answer: nothing is hidden
  expect(foldWork(partsOf([step("Read", {}), text("Hi")])).work).toEqual([]); // too short to be worth folding
});

test("an edit's before and after, when they arrived whole", () => {
  expect(editDiff(JSON.stringify({ old_string: "a", new_string: "b" }))).toEqual([{ before: "a", after: "b" }]);
  expect(editDiff(JSON.stringify({ file_path: "x", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }] }))).toHaveLength(2);
  expect(editDiff('{"old_string":"a')).toBeNull();
  expect([900, 61_000, 3_700_000].map(duration)).toEqual(["1s", "1m 1s", "1h 1m"]);
});

test("the side thread open beside each conversation is remembered, closing forgets it, and the list stays short", () => {
  let m = withOpenSide(withOpenSide({}, "a", "x"), "b", "y");
  expect(m).toEqual({ a: "x", b: "y" });
  m = withOpenSide(m, "a", "z"); expect(Object.keys(m)).toEqual(["b", "a"]); // most recent last
  expect(withOpenSide(m, "a", null)).toEqual({ b: "y" });
  for (let i = 0; i < 150; i++) m = withOpenSide(m, "m" + i, "s");
  expect(Object.keys(m).length).toBe(100); expect(m.b).toBeUndefined(); expect(m.m149).toBe("s");
});

test("conversations are grouped: what needs you or is running first, then by day", () => {
  const now = new Date(2026, 2, 12, 12).getTime(), day = 86400_000;
  const t = (title: string, ago: number, o = {}) => ({ id: title, agent: "codex", ws: "w", title, preview: "", createdAt: 0, updatedAt: now - ago, turns: 1, running: false, ...o });
  const all = [t("a", 1000), t("b", day), t("c", 3 * day), t("d", 40 * day), t("run", 2 * day, { running: true }), t("ask", 5 * day, { running: true, waiting: true })];
  expect(groupThreads(all, "", now).map(([g, l]) => [g, l.map((x) => x.title)])).toEqual([["Active", ["ask", "run"]], ["Today", ["a"]], ["Yesterday", ["b"]], ["Last 7 days", ["c"]], ["Older", ["d"]]]);
  expect(groupThreads([t("Fix login", 1), t("Docs", 2)], "LOG fix", now)[0]![1].map((x) => x.title)).toEqual(["Fix login"]);
  expect(groupThreads(all, "zzz", now)).toEqual([]);
  // resolved ones go last, whatever their age
  expect(groupThreads([t("put away", 1, { resolved: { at: now } }), t("old", 40 * day)], "", now).map(([g, l]) => [g, l.map((x) => x.title)])).toEqual([["Older", ["old"]], ["Resolved", ["put away"]]]);
});
