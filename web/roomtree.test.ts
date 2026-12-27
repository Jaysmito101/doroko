import { expect, test } from "bun:test";
import { flipFolder, openFolders, treeRows } from "./roomtree.ts";

const files = ["skills/notes.md", "README.md", "notes/old/2025.md", "notes/lessons.md", "skills/home.md", "notes.txt"].map((path) => ({ path, size: 1, at: 1 }));
const shown = (open: (p: string) => boolean) => treeRows(files, open).map((r) => "  ".repeat(r.depth) + r.name + ("file" in r ? "" : `/ ${r.count}`));

test("files are shown under their folders, folders first, and a closed one hides what is in it", () => {
  expect(shown(() => true)).toEqual(["notes/ 2", "  old/ 1", "    2025.md", "  lessons.md", "skills/ 2", "  home.md", "  notes.md", "notes.txt", "README.md"]);
  expect(shown((p) => p !== "notes")).toEqual(["notes/ 2", "skills/ 2", "  home.md", "  notes.md", "notes.txt", "README.md"]);
  expect(treeRows([], () => true)).toEqual([]);
});

test("folders start closed, and are as they were left for each agent", () => {
  const mem = new Map<string, string>(), store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  expect(openFolders("a", store)).toEqual([]);
  const two = flipFolder("a", flipFolder("a", [], "notes", store), "skills", store);
  expect(openFolders("a", store)).toEqual(["notes", "skills"]);
  flipFolder("a", two, "notes", store);
  expect([openFolders("a", store), openFolders("b", store)]).toEqual([["skills"], []]);
  for (const k of mem.keys()) mem.set(k, "{broken");
  expect(openFolders("a", store)).toEqual([]);
});
