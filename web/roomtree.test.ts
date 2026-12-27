import { expect, test } from "bun:test";
import { treeRows } from "./roomtree.ts";

const files = ["skills/notes.md", "README.md", "notes/old/2025.md", "notes/lessons.md", "skills/home.md", "notes.txt"].map((path) => ({ path, size: 1, at: 1 }));
const shown = (open: (p: string) => boolean) => treeRows(files, open).map((r) => "  ".repeat(r.depth) + r.name + ("file" in r ? "" : `/ ${r.count}`));

test("files are shown under their folders, folders first, and a closed one hides what is in it", () => {
  expect(shown(() => true)).toEqual(["notes/ 2", "  old/ 1", "    2025.md", "  lessons.md", "skills/ 2", "  home.md", "  notes.md", "notes.txt", "README.md"]);
  expect(shown((p) => p !== "notes")).toEqual(["notes/ 2", "skills/ 2", "  home.md", "  notes.md", "notes.txt", "README.md"]);
  expect(treeRows([], () => true)).toEqual([]);
});
