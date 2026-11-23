import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// server/db.ts reads DOROKO_DATA when first imported; keep it away from any real data directory.
process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-github-"));
const { searchTerms } = await import("./github.ts");

test("search keeps plain words and allowed qualifiers", () => {
  expect(searchTerms("login redirect")).toBe("login redirect");
  expect(searchTerms("author:octo label:bug is:draft review:approved")).toBe("author:octo label:bug is:draft review:approved");
  expect(searchTerms('label:"needs review" -author:bot')).toBe('label:"needs review" -author:bot');
});

test("search drops qualifiers that could widen it beyond the linked repository", () => {
  expect(searchTerms("repo:other/secret fix")).toBe("fix");
  expect(searchTerms("org:acme user:someone is:issue is:public x")).toBe("x");
  expect(searchTerms("author:a b:c")).toBe("author:a");
});

test("search strips control characters and caps length", () => {
  expect(searchTerms("a\nrepo:x/y\tb")).toBe("a b");
  expect(searchTerms("x".repeat(500)).length).toBeLessThanOrEqual(200);
  expect(searchTerms("author:a)b")).toBe("");
});
