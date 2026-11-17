import { describe, expect, test } from "bun:test";
import { applyChoices, hasMarkers, parseConflicts } from "./conflicts.ts";

const doc = ["top\n", "<<<<<<< HEAD\n", "ours 1\n", "=======\n", "theirs 1\n", ">>>>>>> feature\n", "middle\n",
  "<<<<<<< HEAD\n", "ours 2\n", "ours 2b\n", "=======\n", "theirs 2\n", ">>>>>>> feature\n", "bottom\n"].join("");

describe("parseConflicts", () => {
  test("splits plain text and conflict blocks, with labels", () => {
    const r = parseConflicts(doc);
    expect(r.count).toBe(2);
    expect(r.malformed).toBe(false);
    expect(r.segs.map((s) => s.kind)).toEqual(["text", "conflict", "text", "conflict", "text"]);
    expect(r.segs[1]).toMatchObject({ ours: "ours 1\n", theirs: "theirs 1\n", oursLabel: "HEAD", theirsLabel: "feature" });
    expect(r.segs[3]).toMatchObject({ ours: "ours 2\nours 2b\n", theirs: "theirs 2\n" });
  });
  test("diff3 style keeps the base section", () => {
    const r = parseConflicts("<<<<<<< HEAD\na\n||||||| merged common ancestors\nbase\n=======\nb\n>>>>>>> topic\n");
    expect(r.segs[0]).toMatchObject({ kind: "conflict", ours: "a\n", base: "base\n", theirs: "b\n" });
  });
  test("a file without conflicts is one text segment", () => {
    expect(parseConflicts("just\ntext\n")).toEqual({ segs: [{ kind: "text", text: "just\ntext\n" }], count: 0, malformed: false });
    expect(parseConflicts("")).toEqual({ segs: [], count: 0, malformed: false });
  });
  test("a stray ======= line outside a conflict (e.g. a markdown heading) is plain text", () => {
    const r = parseConflicts("Title\n=======\nbody\n");
    expect(r.count).toBe(0);
    expect(r.segs).toEqual([{ kind: "text", text: "Title\n=======\nbody\n" }]);
  });
  test("unterminated markers are reported as malformed, never half-parsed", () => {
    expect(parseConflicts("<<<<<<< HEAD\nours\n=======\ntheirs\n").malformed).toBe(true);
    expect(parseConflicts("<<<<<<< HEAD\nours\n").malformed).toBe(true);
  });
  test("CRLF and a missing final newline survive", () => {
    const r = parseConflicts("a\r\n<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> t\r\nz");
    expect(r.count).toBe(1);
    expect(applyChoices(r.segs, ["ours"])).toBe("a\r\nx\r\nz");
    expect(applyChoices(r.segs, ["theirs"])).toBe("a\r\ny\r\nz");
  });
});

describe("applyChoices", () => {
  const { segs } = parseConflicts(doc);
  test("ours / theirs / both per conflict", () => {
    expect(applyChoices(segs, ["ours", "theirs"])).toBe("top\nours 1\nmiddle\ntheirs 2\nbottom\n");
    expect(applyChoices(segs, ["theirs", "ours"])).toBe("top\ntheirs 1\nmiddle\nours 2\nours 2b\nbottom\n");
    expect(applyChoices(segs, ["both", "both"])).toBe("top\nours 1\ntheirs 1\nmiddle\nours 2\nours 2b\ntheirs 2\nbottom\n");
  });
  test("the number and values of choices are validated", () => {
    expect(() => applyChoices(segs, ["ours"])).toThrow(/expected 2 choices/);
    expect(() => applyChoices(segs, ["ours", "x" as any])).toThrow(/ours, theirs or both/);
  });
  test('"both" adds a newline when ours has none (end of file)', () => {
    const r = parseConflicts("<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> t\n");
    expect(applyChoices([{ ...(r.segs[0] as any), ours: "x" }], ["both"])).toBe("x\ny\n");
  });
  test("the result has no markers left", () => { expect(hasMarkers(applyChoices(segs, ["both", "ours"]))).toBe(false); });
});

describe("hasMarkers", () => {
  test("detects each marker kind, ignores ordinary text", () => {
    expect(hasMarkers("a\n<<<<<<< HEAD\n")).toBe(true);
    expect(hasMarkers("a\n>>>>>>> x\n")).toBe(true);
    expect(hasMarkers("a\n=======\nb\n")).toBe(true);
    expect(hasMarkers("a <<<<<<< not at line start\nb ======= x\n")).toBe(false);
    expect(hasMarkers("")).toBe(false);
  });
});
