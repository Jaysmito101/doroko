import { expect, test } from "bun:test";
import { treeRows } from "./filetree.ts";

const files = ["README.md", "src/web/a.ts", "src/web/b.ts", "src/daemon/c.ts", "docs/guide/x.md"].map((path) => ({ path }));
const rows = (c = new Set<string>()) => treeRows(files, (f) => f.path, c);

test("folders come first, single-child chains are joined, files are sorted", () => {
  expect(rows().map((r) => (r.kind === "dir" ? `${"  ".repeat(r.depth)}[${r.name}]` : `${"  ".repeat(r.depth)}${r.name}`))).toEqual([
    "[docs/guide]", "  x.md", "[src]", "  [daemon]", "    c.ts", "  [web]", "    a.ts", "    b.ts", "README.md",
  ]);
});

test("a folder knows every file below it, and a collapsed folder hides its rows", () => {
  const src = rows().find((r) => r.kind === "dir" && r.name === "src");
  expect(src && src.kind === "dir" && src.files.length).toBe(3);
  const hidden = rows(new Set(["src"]));
  expect(hidden.some((r) => r.kind === "file" && r.name === "a.ts")).toBe(false);
  expect(hidden.find((r) => r.kind === "dir" && r.name === "src")).toMatchObject({ open: false });
});
