import { expect, test } from "bun:test";
import { compareRevisions, diffSections, embedAttachments, fingerprint, splitDiff, unifiedRows, withoutTitleHeading } from "./patchmodel.ts";

const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,3 @@
 keep
-old
+new
 tail
`;

test("splitDiff pairs removed and added lines and counts them", () => {
  const [f] = splitDiff(diff, ["a.ts"]);
  expect(f!.path).toBe("a.ts");
  expect(f!.added).toBe(1);
  expect(f!.removed).toBe(1);
  expect(f!.rows.some((r) => r.kind === "change" && r.before === "old" && r.after === "new")).toBe(true);
});

test("unifiedRows lists removals before additions with line numbers", () => {
  const rows = unifiedRows(splitDiff(diff, ["a.ts"])[0]!.rows);
  const kinds = rows.map((r) => r.kind);
  expect(kinds.indexOf("del")).toBeLessThan(kinds.indexOf("add"));
  expect(rows.find((r) => r.kind === "add")?.text).toBe("new");
});

test("embedAttachments links local images by file name and leaves URLs alone", () => {
  const att = [{ id: "abc", name: "Before-After.svg", kind: "image" }] as any;
  const { text, used } = embedAttachments("![x](before-after.svg) ![y](https://e.com/p.png) ![z](nope.png)", att);
  expect(text).toContain("![x](doroko-image:attachment/abc)");
  expect(text).toContain("https://e.com/p.png");
  expect(text).toContain("![z](nope.png)");
  expect([...used]).toEqual(["abc"]);
});

test("withoutTitleHeading drops the heading only when it is the page title", () => {
  expect(withoutTitleHeading("# Retry uploads\n\nBody", "Retry uploads")).toBe("Body");
  expect(withoutTitleHeading("# Retry uploads\n\nBody", "Other")).toBe("# Retry uploads\n\nBody");
});

test("a diff splits into one section per file, in splitDiff's order", () => {
  const two = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/b.ts b/b.ts\nnew file mode 100644\n--- /dev/null\n+++ b/b.ts\n@@ -0,0 +1 @@\n+z\n";
  const s = diffSections(two);
  expect(s.length).toBe(2);
  expect(s[0]).toBe("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n");
  expect(s.join("")).toBe(two);
  expect(splitDiff(two, ["a.ts", "b.ts"]).map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
  expect(diffSections("")).toEqual([]);
});

test("files are compared with the previous revision", () => {
  const { status, dropped } = compareRevisions(
    [{ path: "a", text: "1" }, { path: "b", text: "2" }, { path: "c", text: "3" }],
    [{ path: "a", text: "1" }, { path: "b", text: "x" }, { path: "d", text: "4" }]);
  expect(Object.fromEntries(status)).toEqual({ a: "same", b: "changed", c: "new" });
  expect(dropped).toEqual(["d"]);
  expect(fingerprint("abc")).toBe(fingerprint("abc"));
  expect(fingerprint("abc")).not.toBe(fingerprint("abd"));
});