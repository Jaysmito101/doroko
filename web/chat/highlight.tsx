import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { tokenize } from "../tokenize.ts";
import { syntax, useGrammar, type Token } from "./syntax.ts";
export { isDiff } from "./isdiff.ts";

/** Syntax colour for what shows in a step: a shell command (with heredocs and the code inside them), code in an edit, JSON, and diffs. Text only; nothing is ever HTML. */

const colour = (line: string): ComponentChildren[] => tokenize(line).map((t, i) => (t.t ? <span class={"tk-" + t.t} key={i}>{t.v}</span> : t.v));
const SHELL = /(#.*)|("(?:[^"\\]|\\.)*"?|'[^']*'?)|(\$\{[^}]*\}?|\$\(|\$[A-Za-z_][A-Za-z0-9_]*|\$[?!#@*$0-9])|(&&|\|\||[|;<>&]+)|(\s+)|([^\s"'$|;<>&#]+)/g;
const HEREDOC = /<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/;
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "in", "function", "export", "local", "return", "set", "unset", "cd", "source", "exit", "sudo", "time"]);

/** One line of shell: the command word of each pipeline stage, flags, strings, variables, operators and comments. */
function shellLine(line: string): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let cmd = true, m: RegExpExecArray | null;
  SHELL.lastIndex = 0;
  let i = 0;
  while ((m = SHELL.exec(line))) {
    const [all, comment, str, variable, op, space, word] = m;
    const key = i++;
    if (comment !== undefined) out.push(<span class="tk-c" key={key}>{all}</span>);
    else if (str !== undefined) { out.push(<span class="tk-s" key={key}>{all}</span>); cmd = false; }
    else if (variable !== undefined) { out.push(<span class="tk-v" key={key}>{all}</span>); cmd = false; }
    else if (op !== undefined) { out.push(<span class="tk-o" key={key}>{all}</span>); cmd = /^(&&|\|\||\||;|&)$/.test(all.trim()) ? true : cmd; }
    else if (space !== undefined) out.push(all);
    else if (word !== undefined) {
      if (KEYWORDS.has(word)) { out.push(<span class="tk-k" key={key}>{word}</span>); cmd = word !== "in"; }
      else if (cmd && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { out.push(<span class="tk-cmd" key={key}>{word}</span>); cmd = false; }
      else if (/^-{1,2}[A-Za-z]/.test(word)) out.push(<span class="tk-f" key={key}>{word}</span>);
      else if (/^\d[\d.]*$/.test(word)) out.push(<span class="tk-n" key={key}>{word}</span>);
      else out.push(word);
    }
  }
  return out;
}

/** A shell command as written: heredoc bodies (a python or SQL script fed in) are coloured as code, not as shell. */
export function Shell({ text }: { text: string }) {
  let end: string | null = null;
  return <>{text.split("\n").map((l, i) => {
    let body: ComponentChildren;
    if (end !== null) {
      if (l.trim() === end) { end = null; body = <span class="tk-k">{l}</span>; } else body = colour(l);
    } else {
      body = shellLine(l);
      const h = HEREDOC.exec(l);
      if (h) end = h[2]!;
    }
    return <span key={i}>{i > 0 && "\n"}{body}</span>;
  })}</>;
}

export const renderTokens = (row: Token[]) => row.map(({ text, cls }, i) => cls ? <span class={cls} key={i}>{text}</span> : text);

const RECOLOUR_MS = 300;
export function Code({ text, file, change, open }: { text: string; file: string; change?: "add" | "del"; /** Still being written: what was just added stays plain for a moment, rather than reading all of it again for every few letters. */ open?: boolean }) {
  const ready = useGrammar(file), did = useRef({ text: "", at: 0 }), [, tick] = useState(0);
  if (!open || !did.current.text || !text.startsWith(did.current.text) || Date.now() - did.current.at >= RECOLOUR_MS) did.current = { text, at: did.current.text === text ? did.current.at : Date.now() };
  const done = did.current.text, rest = text.slice(done.length);
  useEffect(() => { if (!rest) return; const t = setTimeout(() => tick((n) => n + 1), RECOLOUR_MS); return () => clearTimeout(t); }, [rest]);
  const rows = useMemo(() => syntax(done, file).map((row, i) => <span key={i} class={change}>{!change && i > 0 && "\n"}{renderTokens(row)}{change && "\n"}</span>), [done, file, ready, change]);
  return <>{rows}{rest}</>;
}

/** JSON as the tools send it (keys, strings, numbers, literals). */
export function Json({ text }: { text: string }) {
  return <>{text.split("\n").map((l, i) => <span key={i}>{i > 0 && "\n"}{l.split(/("(?:[^"\\]|\\.)*"\s*:?)/).map((p, j) => (p.startsWith('"') ? (p.trimEnd().endsWith(":") ? <span class="tk-key" key={j}>{p}</span> : <span class="tk-s" key={j}>{p}</span>) : p.split(/\b(true|false|null)\b|(-?\b\d[\d.eE+-]*\b)/).map((q, k) => (q === undefined ? null : /^(true|false|null)$/.test(q) ? <span class="tk-k" key={k}>{q}</span> : /^-?\d/.test(q) ? <span class="tk-n" key={k}>{q}</span> : q))))}</span>)}</>;
}

export function Diff({ text }: { text: string }) {
  return <>{text.replace(/\n$/, "").split("\n").map((l, i) => {
    const c = /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(l) ? "meta" : l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "";
    return <span class={"dl" + (c ? " dl-" + c : "")} key={i}>{l + "\n"}</span>;
  })}</>;
}
