import { expect, test } from "bun:test";
import { isDiff } from "./isdiff.ts";

test("only real unified diffs are drawn as diffs", () => {
  expect(isDiff("diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n")).toBe(true);
  expect(isDiff("@@ -3,4 +3,5 @@ fn\n a")).toBe(true);
  expect(isDiff("- a list item\n+ another\nsrc/x.ts:4: match")).toBe(false);
  expect(isDiff("")).toBe(false);
});
