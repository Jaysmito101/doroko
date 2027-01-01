import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { fileIn, inside, parseRef, quote } from "./places.ts";

const root = resolve("/work/app");
test("files an agent names open only inside the folder", () => {
  expect(parseRef("src/a.ts:12-20")).toEqual({ path: "src/a.ts", line: 12 });
  expect(parseRef("src\\a.ts:3:9")).toEqual({ path: "src/a.ts", line: 3 });
  expect(fileIn(root, "./src/a.ts:7")).toEqual({ file: join(root, "src", "a.ts"), line: 7 });
  expect(fileIn(root, join(root, "b.ts"))).toEqual({ file: join(root, "b.ts") });
  for (const bad of ["../secret", "src/../../x", resolve("/etc/passwd"), "", "a\0b", "//server/share/x", "\\\\server\\share\\x"]) expect([bad, fileIn(root, bad)]).toEqual([bad, null]);
  expect(inside(root, root)).toBeNull();
  expect(inside(root, root + "-other" + "/x")).toBeNull();
});
test("a selection is quoted whole, a long one only named", () => {
  expect(quote("a.ts", "typescript", "x\n", 3, 3)).toBe("a.ts:3\n```typescript\nx\n```\n\n");
  expect(quote("a.md", "markdown", "```\nx\n```", 1, 3)).toBe("a.md:1-3\n````markdown\n```\nx\n```\n````\n\n");
  expect(quote("a.ts", "typescript", "x".repeat(4001), 1, 90)).toBe("a.ts:1-90\n\n");
});
