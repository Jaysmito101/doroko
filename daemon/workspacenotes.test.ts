import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A throwaway config folder and home, set before the modules read them (see chatthreads.test.ts).
const tmp = mkdtempSync(join(tmpdir(), "doroko-notes-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const { configDir } = await import("./paths.ts");
const notes = await import("./workspacenotes.ts");
const { validNotesQuery, validateRpc } = await import("../shared/rpc.ts");
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});
mkdirSync(join(tmp, "a")); mkdirSync(join(tmp, "b")); mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "w1", name: "app", path: join(tmp, "a") }, { id: "w2", name: "infra", path: join(tmp, "b") }]));

const deploy = notes.save("w1", undefined, "Deploy", "Run the tests first.\nThen bun run deploy.\nNever on Fridays.");
const style = notes.save("w1", undefined, "Style", "Tabs, not spaces.");
const keys = notes.save("w2", undefined, "Keys", "The deploy key lives in the vault.");

test("small notes go in whole; big ones only by title and where to look", () => {
  expect(notes.promptContext("w1")).toContain("Never on Fridays.");
  notes.save("w1", undefined, "Big", "x".repeat(1600));
  const p = notes.promptContext("w1");
  expect(p).toContain('"Deploy", "Style"');
  expect(p).not.toContain("Fridays");
  expect(p).toContain("notes.search");
  expect(notes.promptContext("w2")).toContain("The deploy key lives in the vault.");
  notes.remove("w1", notes.list("w1").find((n) => n.title === "Big")!.id);
});

test("notes are mirrored as files an agent can rg, and removed with the note", () => {
  const f = join(notes.notesDir(), "w1", `${deploy.id}.md`);
  expect(readFileSync(f, "utf8")).toBe("# Deploy\n\nRun the tests first.\nThen bun run deploy.\nNever on Fridays.\n");
  notes.remove("w1", style.id);
  expect(existsSync(join(notes.notesDir(), "w1", `${style.id}.md`))).toBe(false);
});

test("the key changes only when the notes do", () => {
  const k = notes.notesKey("w1");
  expect(notes.notesKey("w1")).toBe(k);
  notes.save("w1", deploy.id, "Deploy", "Run the tests first.\nThen bun run deploy.\nNever on Fridays.\nTag the release.");
  expect(notes.notesKey("w1")).not.toBe(k);
});

test("search finds lines (plain text, case-insensitive, a|b), in this workspace or all of them", () => {
  expect(notes.queryNotes({ op: "search", query: "FRIDAY" }, "w1")).toBe(`${deploy.id} "Deploy"\n3: Never on Fridays.`);
  expect(notes.queryNotes({ op: "search", query: "vault" }, "w1")).toBe("no matches");
  const all = notes.queryNotes({ op: "search", query: "deploy", ws: "all" }, "w1");
  expect(all).toContain(`${deploy.id} "Deploy"`); expect(all).not.toContain("app / "); expect(all).toContain(`infra / ${keys.id} "Keys"\n1: The deploy key`);
  expect(notes.queryNotes({ op: "search", query: "tests|tag", context: 0 }, "w1")).toBe(`${deploy.id} "Deploy"\n1: Run the tests first.\n4: Tag the release.`);
  expect(notes.queryNotes({ op: "search", query: "(.*)+$" }, "w1")).toBe("no matches"); // not a regex
  expect(() => notes.queryNotes({ op: "search", query: "x", ws: "nope" }, "w1")).toThrow(/no workspace/);
});

test("read gives just the lines asked for; list is one line per note", () => {
  expect(notes.queryNotes({ op: "read", id: deploy.id, from: 2, lines: 2 }, "w1")).toBe(`${deploy.id} "Deploy" lines 2-3 of 4\nThen bun run deploy.\nNever on Fridays.`);
  expect(notes.queryNotes({ op: "read", id: keys.id }, "w1")).toContain("vault"); // another workspace on this device
  expect(() => notes.queryNotes({ op: "read", id: "0000000000000000" }, "w1")).toThrow(/unknown note/);
  expect(notes.queryNotes({ op: "list" }, "w1")).toBe(`${deploy.id} "Deploy" (4 lines)`);
});

test("a read from another device is validated strictly", () => {
  expect(validNotesQuery({ op: "search", query: "x", limit: 5 })).toEqual({ op: "search", query: "x", limit: 5 });
  expect(validNotesQuery({ op: "search" })).toBeNull();
  expect(validNotesQuery({ op: "read", id: "../x" })).toBeNull();
  expect(validNotesQuery({ op: "list", lines: 999 })).toBeNull();
  expect(validNotesQuery({ op: "write" })).toBeNull();
  expect(validateRpc("notes.query", { op: "list", ws: "all", extra: 1 })).toEqual({ op: "list", ws: "all" });
});
