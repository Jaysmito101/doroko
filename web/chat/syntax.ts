import type { Parser } from "@lezer/common";
import { useEffect, useState } from "preact/hooks";
import { tokenize } from "../tokenize.ts";
import type { Line } from "../../shared/diffparse.ts";

export type Token = { text: string; cls: string };
const aliases = new Map(Object.entries({ typescript: "ts", javascript: "js", python: "py", rust: "rs", "c++": "cpp", golang: "go" }));
export const fenceFile = (name: string) => "snippet." + (aliases.get(name.toLowerCase()) ?? name);

/**
 * The grammars, each fetched when a message first shows code in that language. All of them with the editor they belong to (web/lang.ts) are over a
 * megabyte, which every start of the app would pay for. Each has a file here: Bun (1.3.0) writes a broken chunk for a package that is imported both ways. The first ones are the plain parsers; the others only exist as part of the editor's packages.
 */
const js = (dialect = "") => () => import("./grammars/javascript.ts").then((m) => m.grammar(dialect));
const GRAMMARS: [RegExp, () => Promise<Parser>][] = [
  [/\.[mc]?ts$/, js("ts")], [/\.tsx$/, js("jsx ts")], [/\.[mc]?js$/, js()], [/\.jsx$/, js("jsx")],
  [/\.jsonc?$|^\.(prettier|eslint)rc$/, () => import("./grammars/json.ts").then((m) => m.grammar)],
  [/\.(css|scss|less)$/, () => import("./grammars/css.ts").then((m) => m.grammar)],
  [/\.pyi?$/, () => import("./grammars/python.ts").then((m) => m.grammar)],
  [/\.rs$/, () => import("./grammars/rust.ts").then((m) => m.grammar)],
  [/\.(c|h|cc|hh|cpp|hpp|cxx|hxx|mm)$/, () => import("./grammars/cpp.ts").then((m) => m.grammar)],
  [/\.ya?ml$/, () => import("./grammars/yaml.ts").then((m) => m.grammar)],
  [/\.(xml|svg|plist)$/, () => import("./grammars/xml.ts").then((m) => m.grammar)],
  [/\.java$/, () => import("./grammars/java.ts").then((m) => m.grammar)],
  [/\.go$/, () => import("./grammars/go.ts").then((m) => m.grammar)],
  [/\.(html?|svelte|vue)$/, () => import("./grammars/html.ts").then((m) => m.grammar)],
  [/\.(md|markdown|mdx)$/, () => import("./grammars/markdown.ts").then((m) => m.grammar)],
  [/\.(sql|mysql|pgsql)$/, () => import("./grammars/sql.ts").then((m) => m.grammar)],
  [/\.php$/, () => import("./grammars/php.ts").then((m) => m.grammar)],
];
const SHADER = /\.(glsl|vert|frag|comp|geom|tesc|tese|hlsl|hlsli)$/i;
const grammarOf = (file: string) => { const name = SHADER.test(file) ? "shader.cpp" : (file.split("/").pop() ?? file).toLowerCase(); return GRAMMARS.findIndex(([r]) => r.test(name)); };
let paint: typeof import("./grammars/highlight.ts") | undefined; // fetched along with the first grammar
const parsers = new Map<number, Parser | null>(), loading = new Map<number, Promise<void>>();
/** Resolves when code in this file's language can be coloured properly. One that cannot be fetched stays with the simple colours. */
export function loadGrammar(file: string): Promise<void> {
  const i = grammarOf(file);
  if (i < 0 || parsers.has(i)) return Promise.resolve();
  let p = loading.get(i);
  if (!p) loading.set(i, p = Promise.all([GRAMMARS[i]![1](), import("./grammars/highlight.ts")]).then(([g, h]) => { paint = h; parsers.set(i, g); }, () => { parsers.set(i, null); }));
  return p;
}
/** For a component that shows code: fetches the grammar and draws again once it is there. The answer belongs in the list of what `syntax` depends on. */
export function useGrammar(file: string): boolean {
  const i = grammarOf(file), [, tick] = useState(0);
  useEffect(() => {
    if (i < 0 || parsers.has(i)) return;
    let on = true; void loadGrammar(file).then(() => { if (on) tick((n) => n + 1); });
    return () => { on = false; };
  }, [i]);
  return parsers.has(i);
}

/** Parse whole excerpts so multiline comments and strings keep their colour.
 * The renderer only receives literal text and classes from our own grammar. */
export function syntax(text: string, file: string): Token[][] {
  // File peeks can contain megabytes of generated code. Avoid blocking chat on a full parse.
  if (text.length > 100_000) return text.split("\n").map(text => [{ text, cls: "" }]);
  const shader = SHADER.test(file), parser = parsers.get(grammarOf(file));
  if (parser && paint) {
    const rows: Token[][] = [[]];
    let offset = 0;
    paint.highlightCode(text, parser.parse(text), paint.classHighlighter, (value, cls) => {
      offset += value.length;
      if (cls === "tok-variableName" && text[offset] === "(") cls = "tok-call";
      if (shader && /^(uniform|varying|attribute|in|out|inout|layout|precision|highp|lowp|mediump|readonly|writeonly|shared|buffer)$/.test(value)) cls = "tok-keyword";
      rows[rows.length - 1]!.push({ text: value, cls });
    }, () => { rows.push([]); offset++; });
    return rows;
  }
  return text.split("\n").map(line => tokenize(line).map(t => ({ text: t.v, cls: t.t && "tk-" + t.t })));
}

export type Mode = "Diff" | "Before" | "After";
export type SourceRow = Line & { tokens: Token[] };

/** Parse each side separately. A deletion must never change how the new code parses. */
export function diffRows(lines: Line[], file: string, mode: Mode): SourceRow[] {
  const tokens = new Map<Line, Token[]>();
  for (const side of ["Before", "After"]) {
    if (mode !== "Diff" && mode !== side) continue;
    const skip = side === "Before" ? "add" : "del";
    const source = lines.filter(l => l.kind !== skip && l.kind !== "meta");
    const rows = syntax(source.map(l => l.text).join("\n"), file);
    source.forEach((l, i) => tokens.set(l, rows[i]!));
  }
  return lines.filter(l => tokens.has(l) || l.kind === "meta").map(l => ({
    ...l, tokens: tokens.get(l) ?? [{ text: l.text, cls: "tok-comment" }],
  }));
}
