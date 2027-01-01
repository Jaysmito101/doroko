import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { baseline, cleaned, compare, countNow, finds, raised, report } from "../scripts/design-check.ts";
import { TOKENS } from "./designtokens.ts";

const read = (f: string) => readFileSync(join(import.meta.dir, f), "utf8").replace(/\r/g, "");
const css = read("styles/tokens.css").replace(/\/\*[\s\S]*?\*\//g, "");
/** The tokens in the block that starts with `head`. */
const block = (head: string) => { const at = css.indexOf(head); expect(at).toBeGreaterThan(-1); const from = css.indexOf("{", at + head.length - 1), body = css.slice(from + 1, css.indexOf("}", from)); return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()])); };
const light = block(":root {"), dark = block(':root[data-theme="dark"]');

test("nothing new is styled by hand (docs/design.md)", () => {
  const said = report();
  if (said) throw new Error("\n" + said);
});

test("the check finds what is made by hand, and lets the rest be", () => {
  const kinds = (file: string, text: string) => finds(file, text).map((f) => `${f.line} ${f.kind}`);
  expect(kinds("a.css", ".a { color: #fff; padding: 6px var(--sp-2);\n font-size: 13px; border-radius: 0 0 5px 5px }\n@media (max-width: 700px) { .b:hover { gap: 10px; background: white } }"))
    .toEqual(["1 colour", "1 space", "2 text", "2 corner", "3 space", "3 colour"]);
  expect(kinds("a.css", ".a { color: var(--text); margin: 0 auto 1px; gap: 2px; font-size: .9em; border-radius: 50%; width: 40px; padding: calc(var(--sp-2) * -1); color: color-mix(in srgb, var(--ok) 20%, transparent) } /* #fff 9px */ #fab { top: 0 }")).toEqual([]);
  expect(kinds("a.css", ".a {\n  /* design-ok: the terminal's own black */\n  background: #000;\n  color: #fff;\n}")).toEqual(["4 colour"]);
  expect(kinds("a.tsx", 'const a = "#12ab34"; // "#fff"\n<button class="x" /> /* <button */\n<select />\n<p style={{ padding: "6px" }}>#12</p>')).toEqual(["1 colour", "2 button", "3 select", "4 space"]);
  expect(kinds("a.tsx", '<Button /> <a href="#abc/def" />\n<button /* design-ok: a map pin */ />')).toEqual([]);
});

test("the list of old ones only shrinks", () => {
  const was = { "a.css": { space: 3 }, "b.css": { space: 1 } };
  expect(compare(was, { "a.css": { space: 1 }, "b.css": { space: 2, colour: 1 } })).toEqual({ more: [{ file: "b.css", kind: "colour", was: 0, now: 1 }, { file: "b.css", kind: "space", was: 1, now: 2 }], fewer: [{ file: "a.css", kind: "space", was: 3, now: 1 }] });
  expect(report({ "a.css": { space: 3 } }, { "a.css": { space: 1 } })).toBe(""); // a cleanup never fails the build, written down or not
  expect(cleaned({ "a.css": { space: 3 } }, { "a.css": { space: 1 } })).toContain("a.css space 3 -> 1");
  expect(raised(was, { "c.css": { space: 4 } })).toEqual([]); // moved to another file
  expect(raised(was, { "a.css": { space: 5 } })).toEqual(["space"]);
  expect(raised(baseline(), countNow())).toEqual([]);
});

test("dark is the same whether the device or the person picked it, and changes only values light has", () => {
  expect(block(':root:not([data-theme="light"])')).toEqual(dark);
  expect(Object.keys(dark).filter((n) => !(n in light))).toEqual([]);
  const coloured = Object.keys(light).filter((n) => /#|rgba?\(/.test(light[n]!));
  expect(coloured.filter((n) => !(n in dark))).toEqual([]);
});

test("every value that styles use exists", () => {
  const styles = [...new Bun.Glob("styles/*.css").scanSync(import.meta.dir), "styles.css"].map(read).join("\n").replace(/\/\*[\s\S]*?\*\//g, ""), code = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(import.meta.dir)].map(read).join("\n");
  const known = new Set([...(styles + code).matchAll(/(--[\w-]+)["']?\]?\s*:|setProperty\(["'](--[\w-]+)/g)].map((m) => m[1] ?? m[2]));
  expect([...new Set([...styles.matchAll(/var\((--[\w-]+)\s*\)/g)].map((m) => m[1]!))].filter((n) => !known.has(n))).toEqual([]);
});

test("the design page shows every token and every shared component", () => {
  expect(TOKENS.flatMap((g) => g.tokens.map(([n]) => n)).sort()).toEqual(Object.keys(light).sort());
  const page = read("design.tsx"), made = [...read("ui.tsx").matchAll(/^export (?:function|const|class) ([A-Z][a-z]\w*)/gm)].map((m) => m[1]!);
  const elsewhere = ["BarHeader"]; // moves into the top bar, where the chat's own header shows it
  expect(made.length).toBeGreaterThan(20);
  expect(made.filter((n) => !elsewhere.includes(n) && !new RegExp(`<${n}\\b`).test(page))).toEqual([]);
});
