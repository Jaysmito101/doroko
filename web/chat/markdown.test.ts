import { describe, expect, test } from "bun:test";
import { imagePath, localizeImages, parseInline, parseMarkdown, safeHref } from "./markdown.ts";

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
