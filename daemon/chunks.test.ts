import { expect, test } from "bun:test";
import { ChunkStore } from "./chunks.ts";
import { coAuthorLine } from "./continuous.ts";

test("chunks arrive in any order, retries are fine, and the bytes are handed out once", () => {
  const store = new ChunkStore("edited file", 1024, 10);
  const data = Buffer.from("hello world, this is an edit").toString("base64");
  const parts = [data.slice(0, 12), data.slice(12, 24), data.slice(24)];
  expect(store.add("0123456789abcdef", 2, 3, parts[2]!)).toEqual({ done: false });
  expect(store.add("0123456789abcdef", 0, 3, parts[0]!)).toEqual({ done: false });
  expect(store.add("0123456789abcdef", 0, 3, parts[0]!)).toEqual({ done: false }); // the same chunk again
  expect(() => store.add("0123456789abcdef", 0, 3, "AAAA")).toThrow(/does not match/);
  expect(store.add("0123456789abcdef", 1, 3, parts[1]!)).toEqual({ done: true });
  expect(store.take("0123456789abcdef").toString()).toBe("hello world, this is an edit");
  expect(() => store.take("0123456789abcdef")).toThrow(/missing/);
});

test("uploads are bounded", () => {
  const store = new ChunkStore("edited file", 16, 4);
  expect(() => store.add("0123456789abcdef", 0, 5, "AAAA")).toThrow(/invalid/);
  expect(() => store.add("not-an-id", 0, 1, "AAAA")).toThrow(/invalid/);
  expect(() => store.add("0123456789abcdef", 0, 1, Buffer.alloc(64).toString("base64"))).toThrow(/larger/);
});

test("a co-author trailer is only made from a clean identity", () => {
  expect(coAuthorLine("Ada Lovelace", "ada@example.com")).toBe("Co-authored-by: Ada Lovelace <ada@example.com>");
  expect(coAuthorLine("", "ada@example.com")).toBe("");
  expect(coAuthorLine("Ada", "not an email")).toBe("");
  expect(coAuthorLine("Ada\nSigned-off-by: someone", "ada@example.com")).toBe("");
  expect(coAuthorLine("Ada <x>", "ada@example.com")).toBe("");
});
