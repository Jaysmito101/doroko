import { useEffect, useMemo, useRef } from "preact/hooks";
import { fmtSize } from "./api.ts";
import { useWrap } from "./prefs.ts";
import { Button } from "./ui.tsx";

const KEYWORDS = new Set(("abstract as async await break case catch class const continue def default defer del delete do elif else enum except export extends " +
  "false fn final finally for from func function go if impl import in instanceof interface is lambda let match mod mut namespace new nil none null of override pass " +
  "private protected pub public raise return self static struct super switch this throw true try type typeof use var void while with yield").split(" "));

type Tok = { t: "c" | "s" | "n" | "k" | ""; v: string };

/** Tiny language-agnostic tokenizer (comments, strings, numbers, keywords). Output is plain text nodes. */
export function tokenize(line: string): Tok[] {
  const out: Tok[] = [];
  const re = /(\/\/.*|#.*|\/\*.*?\*\/|--.*)|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?)|(\b\d[\d_.xa-fA-F]*\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m.index > last) out.push({ t: "", v: line.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ t: "c", v: m[1] });
    else if (m[2] !== undefined) out.push({ t: "s", v: m[2] });
    else if (m[3] !== undefined) out.push({ t: "n", v: m[3] });
    else out.push({ t: KEYWORDS.has(m[4]!) ? "k" : "", v: m[4]! });
    last = m.index + m[0].length;
  }
  if (last < line.length) out.push({ t: "", v: line.slice(last) });
  return out;
}

export type FileContent = { path: string; binary: boolean; size: number; truncated?: boolean; content: string };

/** `line` (1-based) is scrolled into view and highlighted, e.g. when arriving from a content search hit. */
export function CodeView({ file, line, onLine }: { file: FileContent; line?: number; onLine?: (n: number) => void }) {
  const lines = useMemo(() => file.content.split("\n"), [file.content]);
  const [wrap, setWrap] = useWrap();
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => { if (line) target.current?.scrollIntoView({ block: "center" }); }, [line, file.path, file.content.length]);
  if (file.binary) return <p class="faint small pad">Binary file ({fmtSize(file.size)}) not shown.</p>;
  const hl = lines.length <= 3000; // keep huge files snappy on phones
  return (
    <div class={"code" + (wrap ? " wrap" : "")}>
      <div class="codemeta row">
        <span>{lines.length} lines · {fmtSize(file.size)}{file.truncated ? " · truncated" : ""}</span>
        <Button sm ghost aria-pressed={wrap} class={wrap ? "btn-on" : ""} onClick={() => setWrap(!wrap)}>Wrap lines</Button>
      </div>
      <div class="dscroll">
        <div class="ctable">
          {lines.map((l, i) => (
            <div class={"cl" + (line === i + 1 ? " target" : "")} key={i} ref={line === i + 1 ? target : undefined}>
              {onLine ? <button type="button" class="dn dn-btn" aria-label={`Select line ${i + 1}`} onClick={() => onLine?.(line === i + 1 ? 0 : i + 1)}>{i + 1}</button> : <span class="dn">{i + 1}</span>}
              <span class="dt">{hl ? tokenize(l).map((t, j) => (t.t ? <span class={"tk-" + t.t} key={j}>{t.v}</span> : t.v)) : l}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
