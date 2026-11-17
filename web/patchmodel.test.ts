import { expect, test } from "bun:test";
import { embedAttachments, splitDiff, unifiedRows, withoutTitleHeading } from "./patchmodel.ts";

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
