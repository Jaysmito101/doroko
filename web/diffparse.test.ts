import { describe, expect, test } from "bun:test";
import { markIntraline, parseDiff, type Line } from "../shared/diffparse.ts";

const del = (text: string): Line => ({ kind: "del", text });
const add = (text: string): Line => ({ kind: "add", text });
const mark = (a: string, b: string) => { const x = del(a), y = add(b); markIntraline([x, y]); return { x, y }; };
const sel = (l: Line) => (l.hl ? l.text.slice(l.hl[0], l.hl[1]) : null);

describe("intra-line highlighting", () => {
  test("highlights only the changed part of a line", () => {
    const { x, y } = mark('const name = "demo";', 'const name = "demo-app-v2";');
    expect(sel(x)).toBeNull();                 // pure insertion: nothing removed from the old line
    expect(sel(y)).toBe("-app-v2");
  });
  test("snaps to whole words", () => {
    const { x, y } = mark("return serve(port, name);", "return serve(port, label);");
    expect(sel(x)).toBe("name");
    expect(sel(y)).toBe("label");
  });
  test("a changed number inside a call", () => {
    const { x, y } = mark("if (port > 1024) {", "if (port > 4096) {");
    expect(sel(x)).toBe("1024");
    expect(sel(y)).toBe("4096");
  });
  test("completely different lines get no highlight (the line colour already says it)", () => {
    const { x, y } = mark("throw new Error('x');", "return null;");
    expect(x.hl).toBeUndefined(); expect(y.hl).toBeUndefined();
  });
  test("identical and very long lines are skipped", () => {
    const same = mark("same", "same");
    expect(same.x.hl).toBeUndefined();
    const long = mark("a".repeat(500) + "1", "a".repeat(500) + "2");
    expect(long.x.hl).toBeUndefined();
  });
  test("pairs runs index by index; unpaired extras get nothing", () => {
    const lines = [del("let a = 1;"), del("let b = 2;"), add("let a = 9;"), add("let b = 8;"), add("let c = 0;")];
    markIntraline(lines);
    expect(sel(lines[0]!)).toBe("1"); expect(sel(lines[2]!)).toBe("9");
    expect(sel(lines[1]!)).toBe("2"); expect(sel(lines[3]!)).toBe("8");
    expect(lines[4]!.hl).toBeUndefined();
  });
});

describe("parseDiff", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts", "index 1..2 100644", "--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,2 @@",
    " keep", "-const x = 1;", "+const x = 2;", "",
  ].join("\n");
  test("parses files, counts and line numbers, and marks the paired change", () => {
    const [f] = parseDiff(diff);
    expect(f).toMatchObject({ path: "a.ts", adds: 1, dels: 1, status: "modified" });
    const lines = f!.hunks[0]!.lines;
    expect(lines.map((l) => l.kind)).toEqual(["ctx", "del", "add"]);
    expect(lines[1]).toMatchObject({ o: 2 }); expect(lines[2]).toMatchObject({ n: 2 });
    expect(sel(lines[1]!)).toBe("1"); expect(sel(lines[2]!)).toBe("2");
  });
  test("new, deleted and binary files", () => {
    const text = ["diff --git a/n b/n", "new file mode 100644", "@@ -0,0 +1 @@", "+hi", "diff --git a/b.png b/b.png", "Binary files differ", ""].join("\n");
    const [n, b] = parseDiff(text);
    expect(n).toMatchObject({ status: "added", adds: 1 });
    expect(b).toMatchObject({ binary: true });
  });
});
