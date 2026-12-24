import { LanguageSupport } from "@codemirror/language";
import { classHighlighter, highlightCode } from "@lezer/highlight";
import { tokenize } from "../tokenize.ts";
import { languageForFile } from "../lang.ts";
import type { Line } from "../../shared/diffparse.ts";

export type Token = { text: string; cls: string };
const aliases = new Map(Object.entries({ typescript: "ts", javascript: "js", python: "py", rust: "rs", "c++": "cpp", golang: "go" }));
export const fenceFile = (name: string) => "snippet." + (aliases.get(name.toLowerCase()) ?? name);

/** Parse whole excerpts so multiline comments and strings keep their colour.
 * The renderer only receives literal text and classes from our own grammar. */
export function syntax(text: string, file: string): Token[][] {
  // File peeks can contain megabytes of generated code. Avoid blocking chat on a full parse.
  if (text.length > 100_000) return text.split("\n").map(text => [{ text, cls: "" }]);
  const shader = /\.(glsl|vert|frag|comp|geom|tesc|tese|hlsl|hlsli)$/i.test(file);
  const { extension } = languageForFile(shader ? "shader.cpp" : file);
  if (extension instanceof LanguageSupport) {
    const rows: Token[][] = [[]];
    let offset = 0;
    highlightCode(text, extension.language.parser.parse(text), classHighlighter, (value, cls) => {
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
