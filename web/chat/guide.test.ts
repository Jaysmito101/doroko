import { expect, test } from "bun:test";
import { VISUAL_MARKER } from "../../shared/widget.ts";
import { readGuide, guideLocation } from "./guide.ts";
import { diffRows, fenceFile, syntax } from "./syntax.ts";

const page = (spec: object) => VISUAL_MARKER + "Update the Doroko dashboard to view this visual.</div><script>dorokoCode(JSON.parse(" +
  JSON.stringify(JSON.stringify(spec).replaceAll("<", "\\u003c")) + "))</script>";
const note = { title: "Return", why: "Stop here" };
const trace = { kind: "function" as const, lines: ["// </script><script>throw 1</script>", "return 1;"], startLine: 283, items: [{ ...note, line: 2 }] };

test("saved code guides decode as data, with exact source and original numbering", () => {
  expect(readGuide(page(trace))).toEqual(trace);
  expect(readGuide(page(trace) + "<script>extra()</script>")).toBeNull();
  expect(readGuide(page(trace).replace("dorokoCode", "dorokoVisual"))).toBeNull();
  expect(readGuide(page(trace).replace("JSON.parse(", "JSON.parse(alert(),"))).toBeNull();
});

test("invalid ranges, non-text fields and malformed links stay out of the native guide", () => {
  for (const spec of [
    { ...trace, items: [] }, { ...trace, lines: ["a", {}] }, { ...trace, startLine: -1 },
    { ...trace, items: [{ ...note, line: 2, end: 1 }] }, { ...trace, items: [{ ...note, line: 3 }] },
    { kind: "flow", items: [note], edges: [{ from: 1, to: 2 }] },
    { kind: "struct", items: [{ name: "n", type: "int", why: [] }] },
    { kind: "patch", items: [{ ...note, file: "a.rs", adds: 1, dels: 0, header: "@@", lines: [{ kind: "add", text: "a", hl: [0, 2] }] }] },
  ]) expect(readGuide(page(spec))).toBeNull();
});

test("guide links use the workspace path and line only", () => {
  expect(guideLocation("C:\\work\\main.cpp:53:4", "C:/work")).toEqual({file:"main.cpp", line:53});
  expect(guideLocation("src/a.ts#L3")).toEqual({file:"src/a.ts", line:3});
  for (const ref of ["../file.js", "loadTile()", "https://example.com/a.js", "/tmp/file.ts", "src/%2e%2e/a.js"]) {
    expect(guideLocation(ref).file).toBeNull();
  }
});

test("shader tokens and multiline comments preserve literal text", () => {
  const source = "float curvature(vec2 uv) {\n  /* first\n     second */ return max(uv.x, 0.0);\n}\n";
  const rows = syntax(source, "mask_gen.glsl");
  expect(rows.map(row => row.map(t => t.text).join("")).join("\n")).toBe(source);
  expect(rows[0]![0]!.cls).toBe("tok-typeName");
  expect(rows[2]![0]!.cls).toBe("tok-comment");
  expect(rows[2]!.find(t => t.text === "max")?.cls).toBe("tok-call");
  expect(syntax("let a: string;", fenceFile("TypeScript"))[0]![0]!.cls).toBe("tok-keyword");
});

test("before and after parse separately without losing intra-line highlights", () => {
  const rows = diffRows([{kind:"del", text:"/* old"}, {kind:"add", text:"const a = 1;", hl:[6,7]}, {kind:"ctx", text:"return a;"}], "a.ts", "Diff");
  expect(rows[0]!.tokens[0]!.cls).toBe("tok-comment");
  expect(rows[1]!.hl).toEqual([6,7]);
  expect(rows[1]!.tokens[0]!.cls).toBe("tok-keyword");
  expect(rows[2]!.tokens[0]!.cls).toBe("tok-keyword");
});
