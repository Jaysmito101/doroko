import { keepSame } from "./Markdown.tsx";
import { describe, expect, test } from "bun:test";
import { filePath, imagePath, localizeImages, localizeLinks, parseInline, parseMarkdown, safeHref, toMarkdown } from "./markdown.ts";

const txt = (i: any[]): string => i.map((x) => (x.t === "text" || x.t === "code" ? x.s : x.c ? txt(x.c) : x.t === "br" ? "\n" : "")).join("");

describe("markdown blocks", () => {
  test("paragraphs, headings, rules", () => {
    const b = parseMarkdown("# Title\n\nSome *text* here\nsecond line\n\n---\n\n### Small");
    expect(b.map((x) => x.t)).toEqual(["h", "p", "hr", "h"]);
    expect((b[0] as any).n).toBe(1);
    expect((b[3] as any).n).toBe(3);
  });
  test("fenced code keeps its content verbatim and survives being unclosed (streaming)", () => {
    const b = parseMarkdown("```ts\nconst a = 1; // **not bold**\n```\n\nafter");
    expect(b[0]).toEqual({ t: "code", lang: "ts", text: "const a = 1; // **not bold**", open: false });
    expect(b[1]!.t).toBe("p");
    const partial = parseMarkdown("```python\nprint('hi')\nmore");
    expect(partial[0]).toMatchObject({ t: "code", lang: "python", open: true });
    expect((partial[0] as any).text).toBe("print('hi')\nmore");
  });
  test("lists, ordered and nested", () => {
    const b = parseMarkdown("- one\n- two\n  - nested a\n  - nested b\n- three\n\n1. first\n2. second");
    const ul = b[0] as any;
    expect(ul.t).toBe("list"); expect(ul.ordered).toBe(false); expect(ul.items).toHaveLength(3);
    expect(ul.items[1].map((x: any) => x.t)).toEqual(["p", "list"]);
    expect((b[1] as any).ordered).toBe(true);
    expect((b[1] as any).items).toHaveLength(2);
  });
  test("quotes and tables", () => {
    const b = parseMarkdown("> quoted\n> more\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |");
    expect(b[0]!.t).toBe("quote");
    const t = b[1] as any;
    expect(t.t).toBe("table"); expect(t.head).toHaveLength(2); expect(t.rows).toHaveLength(2);
    expect(txt(t.rows[1][1])).toBe("4");
  });
  test("deep nesting and huge input do not blow up", () => {
    expect(() => parseMarkdown("> ".repeat(500) + "x")).not.toThrow();
    expect(() => parseMarkdown("- a\n".repeat(5000))).not.toThrow();
    expect(() => parseMarkdown("*".repeat(20000))).not.toThrow();
    expect(() => parseMarkdown("[".repeat(5000) + "](x)")).not.toThrow();
  });
});

describe("markdown inline", () => {
  test("emphasis, code, strike, snake_case is left alone", () => {
    const i = parseInline("**bold** and *it* and `code` and ~~gone~~ and snake_case_name");
    expect(i.map((x) => x.t)).toEqual(["b", "text", "i", "text", "code", "text", "s", "text"]);
    expect(txt(i)).toContain("snake_case_name");
  });
  test("links: only web and mail are active", () => {
    expect(parseInline("[ok](https://example.com/a)")[0]).toMatchObject({ t: "a", href: "https://example.com/a" });
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "vbscript:x", "JAVASCRIPT:alert(1)"]) {
      const i = parseInline(`[click](${bad})`);
      expect(i.some((x) => x.t === "a")).toBe(false);
      expect(txt(i)).toBe("click");
    }
    expect(safeHref("https://a.b/c")).toBe("https://a.b/c");
    expect(safeHref("//evil.com")).toBeNull();
    expect(parseInline("see https://example.com/x.")[1]).toMatchObject({ t: "a", href: "https://example.com/x" });
  });
  test("images: only workspace images; web images become links, never fetched", () => {
    expect(parseInline("![shot](doroko-image:docs/a.png)")[0]).toEqual({ t: "img", path: "docs/a.png", alt: "shot" });
    expect(parseInline("![x](https://evil.example/track.gif)")[0]).toMatchObject({ t: "a", href: "https://evil.example/track.gif" });
    expect(parseInline("![x](data:image/png;base64,AAAA)").some((x) => x.t === "img")).toBe(false);
    for (const bad of ["doroko-image:../secret.png", "doroko-image:/etc/passwd", "doroko-image:a/../../b.png", "doroko-image:C:/x.png", "doroko-image:a\\b.png", "doroko-image:", "doroko-image:%2e%2e/x.png"])
      expect(imagePath(bad)).toBeNull();
    expect(imagePath("doroko-image:./docs/a%20b.png")).toBe("docs/a b.png");
  });
  test("html is just text", () => {
    const i = parseInline("<img src=x onerror=alert(1)> <script>alert(1)</script>");
    expect(i.every((x) => x.t === "text")).toBe(true);
    expect(txt(i)).toContain("<script>");
  });
});

describe("previewing a markdown file: its relative images become workspace images", () => {
  test("resolved against the file's folder", () => {
    expect(localizeImages("![a](img/x.png)", "docs")).toBe("![a](doroko-image:docs/img/x.png)");
    expect(localizeImages("![a](./x.png)", "docs/guide")).toBe("![a](doroko-image:docs/guide/x.png)");
    expect(localizeImages("![a](../x.png)", "docs/guide")).toBe("![a](doroko-image:docs/x.png)");
    expect(localizeImages("![a](img/x.png)", "")).toBe("![a](doroko-image:img/x.png)");
    expect(localizeImages("![a](/assets/x.png)", "docs")).toBe("![a](doroko-image:assets/x.png)"); // a leading slash is the workspace root
    expect(localizeImages("![a](img/my%20pic.png)", "")).toBe("![a](doroko-image:img/my%20pic.png)");
  });
  test("anything that would leave the workspace, or that names another place, is left alone", () => {
    for (const same of ["![a](../x.png)", "![a](../../x.png)", "![a](https://e.example/x.png)", "![a](data:image/png;base64,AAAA)", "![a](//e.example/x.png)", "![a](javascript:alert(1))", "![a](file:///etc/passwd)"])
      expect(localizeImages(same, same.includes("../../") ? "docs" : same.includes("(../x") ? "" : "docs")).toBe(same);
  });
  test("what it produces renders as a workspace image, and what it leaves alone never does", () => {
    const ok = parseInline(localizeImages("![shot](shots/a.png)", "docs"));
    expect(ok[0]).toEqual({ t: "img", path: "docs/shots/a.png", alt: "shot" });
    expect(parseInline(localizeImages("![x](../../etc/passwd)", "docs")).some((n) => n.t === "img")).toBe(false);
  });
  test("links and plain text are untouched", () => {
    const md = "see [the docs](docs/a.md) and text ![not closed";
    expect(localizeImages(md, "x")).toBe(md);
  });
});

describe("previewing a markdown file: links to other files", () => {
  test("resolved against the file's folder, anchors and queries dropped", () => {
    expect(localizeLinks("[g](guide.md)", "docs")).toBe("[g](doroko-file:docs/guide.md)");
    expect(localizeLinks("[g](../README.md#install)", "docs")).toBe("[g](doroko-file:README.md)");
    expect(localizeLinks("[g](/src/app.ts?x=1)", "docs")).toBe("[g](doroko-file:src/app.ts)");
    expect(localizeLinks("[g](./a%20b.md)", "docs")).toBe("[g](doroko-file:docs/a%20b.md)");
  });
  test("web links, anchors, folders and escapes are left alone", () => {
    for (const same of ["[a](https://e.example/x)", "[a](mailto:x@y.z)", "[a](#section)", "[a](docs/)", "[a](../../x.md)", "[a](//e.example/x)", "[a](javascript:alert(1))", "![img](pic.png)"])
      expect(localizeLinks(same, "d")).toBe(same);
  });
  test("an internal link parses to a file node, and cannot be forged to escape", () => {
    expect(parseInline("[g](doroko-file:docs/guide.md)")[0]).toMatchObject({ t: "file", path: "docs/guide.md" });
    for (const bad of ["doroko-file:../x", "doroko-file:/etc/passwd", "doroko-file:a/../../b", "doroko-file:C:/x", "doroko-file:", "doroko-file:a//b"]) {
      expect(filePath(bad)).toBeNull();
      expect(parseInline(`[t](${bad})`).some((n) => n.t === "file")).toBe(false);
    }
  });
});

test("what is copied from a table or a quote reads the same again", () => {
  for (const s of ["| A | B |\n| --- | --- |\n| **x** \\| y | `c` |\n| [l](https://e.example/x) |  |", "First *line*\n\n- one\n- two\n\n3. three\n4. four", "- a\n  - b\n  - c\n- d", "## T\n\n```ts\nlet a = 1;\n```\n\n> q\n>\n> r"]) {
    const once = parseMarkdown(s); expect(parseMarkdown(toMarkdown(once))).toEqual(once);
  }
  expect(toMarkdown(parseMarkdown("| A | B |\n|---|---|\n| 1 | a\\|b |"))).toBe("| A | B |\n| --- | --- |\n| 1 | a\\|b |");
});

test("while a reply is written, what is already there stays the very same, so it is not drawn again", () => {
  const text = "# Title\n\nFirst paragraph.\n\n- one\n- two **bold**\n- thr", was = parseMarkdown(text);
  const next = parseMarkdown(text + "ee and more\n\nLast"), now = keepSame(was, next);
  expect(now).toEqual(next);
  expect(now[0]).toBe(was[0]!); expect(now[1]).toBe(was[1]!);
  const a = was[2]!, b = now[2]!;
  if (a.t !== "list" || b.t !== "list") throw new Error("a list was expected");
  expect(b.items[0]![0]).toBe(a.items[0]![0]!); expect(b.items[1]![0]).toBe(a.items[1]![0]!); expect(b.items[2]![0]).not.toBe(a.items[2]![0]!);
  expect(keepSame(was, parseMarkdown("Something else"))).toEqual(parseMarkdown("Something else"));
});
