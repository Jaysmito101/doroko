import type { ComponentChildren } from "preact";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Button, IconButton, Segmented, Sheet } from "../ui.tsx";
import { guideLocation, type Guide } from "./guide.ts";
import { diffRows, syntax, useGrammar, type Mode, type SourceRow, type Token } from "./syntax.ts";
import type { FileLink } from "./steps.tsx";

type Props = { guide: Guide; title: string; root?: string; link?: FileLink };
type Match = { from: number; to: number; id: number };

// Keep scrolling local to the excerpt, including when a chat is first loaded.
function reveal(pane: HTMLElement | null, selector: string) {
  const target = pane?.querySelector(selector);
  if (!pane || !target) return;
  const a = pane.getBoundingClientRect(), b = target.getBoundingClientRect();
  if (b.top < a.top || b.bottom > a.bottom) pane.scrollTop += b.top - a.top - Math.max(0, (a.height - b.height) / 2);
  if (b.width < a.width && (b.left < a.left + 60 || b.right > a.right)) pane.scrollLeft += b.left - a.left - (a.width - b.width) / 2;
}

function tokens(parts: Token[], hl?: [number, number], hits: Match[] = [], current?: number, symbol?: string) {
  // Syntax, changed spans, and search results can all cross one another.
  const out: ComponentChildren[] = [];
  let pos = 0, i = 0;
  for (const { text, cls } of parts) {
    const start = pos, end = pos + text.length;
    while (pos < end) {
      const hit = hits[i], found = hit && hit.from <= pos;
      let to = Math.min(end, hit ? found ? hit.to : hit.from : end);
      if (hl && pos < hl[1]) to = Math.min(to, pos < hl[0] ? hl[0] : hl[1]);
      const value = text.slice(pos - start, to - start);
      const changed = hl && pos >= hl[0] && pos < hl[1];
      const style = found ? hit.id === current ? "cg-match current" : "cg-match" : changed ? "cg-change" : text === symbol ? "cg-symbol" : "";
      out.push(cls || style ? <span class={cls + " " + style}>{value}</span> : value);
      if (hit && to === hit.to) i++;
      pos = to;
    }
  }
  return out;
}

function Source({ rows, mode, active, targets, select, header, path, children }: {
  path: ComponentChildren; children?: ComponentChildren;
  rows: SourceRow[]; mode?: Mode; active?: [number, number]; targets: Map<number, number>;
  select: (i: number) => void; header?: string;
}) {
  const pane = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null);
  const [wrap, setWrap] = useState(true), [copied, setCopied] = useState(false);
  const [query, setQuery] = useState<string | null>(null), [match, setMatch] = useState(0);
  const [symbol, setSymbol] = useState("");
  const search = useMemo(() => {
    let count = 0;
    const jump = query && /^:\d+$/.test(query) ? Number(query.slice(1)) : null;
    const pattern = query && jump === null ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi") : null;
    const hits = rows.map(row => {
      const list: Match[] = [];
      if (pattern) for (const m of row.text.matchAll(pattern)) list.push({ from: m.index, to: m.index + m[0].length, id: count++ });
      return list;
    });
    const line = jump === null ? -1 : rows.findIndex(row => (mode === "Before" ? row.o : row.n) === jump);
    return { hits, line, count: line < 0 ? count : 1 };
  }, [query, rows, mode]);
  const current = match % (search.count || 1);
  const move = (delta: number) => setMatch((current + delta + search.count) % (search.count || 1));
  const find = (q: string | null) => {
    setQuery(q); setMatch(0);
    if (q === null) pane.current?.focus({ preventScroll: true });
    else requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      if (q !== ":") input.current?.select();
    });
  };
  useLayoutEffect(() => {
    if (search.count) reveal(pane.current, ".cg-match.current, .cg-jump");
    else if (query === null) reveal(pane.current, "[aria-current]");
  }, [search, current, active?.[0], active?.[1], wrap]);
  const copy = async () => {
    const diff = mode === "Diff";
    const body = rows.map(l => (diff ? l.kind === "add" ? "+" : l.kind === "del" ? "-" : l.kind === "meta" ? "" : " " : "") + l.text).join("\n");
    try {
      await navigator.clipboard.writeText(diff ? header + "\n" + body : body);
      setCopied(true); setTimeout(() => setCopied(false), 1400);
    } catch { toast("Could not copy", true); }
  };
  return <div class="cg-editor" onKeyDown={e => {
    if ((e.ctrlKey || e.metaKey) && ["f", "g"].includes(e.key.toLowerCase())) {
      e.preventDefault(); e.stopPropagation(); find(e.key.toLowerCase() === "g" ? ":" : query ?? symbol);
    } else if ((query !== null || symbol) && e.key === "Escape") {
      e.preventDefault(); e.stopPropagation(); find(null); setSymbol("");
    }
  }}>
    <div class="cg-file">
      {path}
      <IconButton icon="search" label="Find in code (Ctrl+F)" aria-pressed={query !== null} onClick={() => find(query === null ? "" : null)} />
      <Button sm ghost aria-pressed={wrap} title="Wrap long lines" onClick={() => setWrap(!wrap)}>Wrap</Button>
      <IconButton icon={copied ? "check" : "copy"} label={copied ? "Copied" : "Copy code"} onClick={copy} />
    </div>
    {children}
    {query !== null && <div class="cg-find">
      <input ref={input} aria-label="Find in code" placeholder="Find or :line" value={query} maxLength={512}
        onInput={e => { setQuery(e.currentTarget.value); setMatch(0); }}
        onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); move(e.shiftKey ? -1 : 1); } }} />
      <span aria-live="polite">{search.count ? (current + 1) + "/" + search.count : query ? "0/0" : ""}</span>
      <IconButton icon="chevron-up" label="Previous match" disabled={!search.count} onClick={() => move(-1)} />
      <IconButton icon="chevron-down" label="Next match" disabled={!search.count} onClick={() => move(1)} />
      <IconButton icon="x" label="Close search" onClick={() => find(null)} />
    </div>}
    <div ref={pane} class="cg-scroll" tabIndex={0} role="region" aria-label="Source code"
      onMouseDown={e => { if (e.detail === 1) setSymbol(""); }}
      onDblClick={e => {
        const el = (e.target as HTMLElement).closest(".tok-variableName, .tok-propertyName, .tok-call, .tok-typeName");
        setSymbol(el?.textContent ?? "");
      }}>
      {header && <div class="cg-hunk">{header}</div>}
      <div class={"cg-lines" + (wrap ? " wrap" : "")}>
        {rows.map((r, j) => {
          const target = targets.get(j + 1), selected = active && j + 1 >= active[0] && j + 1 <= active[1];
          return <div key={j} class={"cg-line cg-" + r.kind + (search.line === j ? " cg-jump" : "")}
            aria-current={selected ? "step" : undefined}
            onClick={() => { if (target !== undefined && !window.getSelection()?.toString()) select(target); }}>
            <div class="cg-gutter">
              {mode && mode !== "After" && <span>{r.o}</span>}
              {mode !== "Before" && (target === undefined ? <span>{r.n}</span> :
                <button type="button" title={"Go to step " + (target + 1)} onClick={e => { e.stopPropagation(); select(target); }}>{r.n}</button>)}
              {mode && <b>{r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""}</b>}
            </div>
            <code>{tokens(r.tokens, r.hl, search.hits[j], current, symbol)}</code>
          </div>;
        })}
      </div>
    </div>
  </div>;
}

function Flow({ guide, index, select }: { guide: Extract<Guide, { kind: "flow" }>; index: number; select: (i: number) => void }) {
  const pane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => reveal(pane.current, "[aria-current]"), [index]);
  const seen = new Set<number>();
  function branch(i: number, label?: string): ComponentChildren {
    const jump = seen.has(i);
    seen.add(i);
    const edges = guide.edges.filter(e => e.from === i + 1);
    return <div class="cg-limb">
      {label !== undefined && <span>{label}</span>}
      <Button sm class={jump ? "cg-link" : ""} aria-current={!jump && index === i ? "step" : undefined} onClick={() => select(i)}>
        {jump && <Icon name="undo" size={13} />}{i + 1}. {guide.items[i]!.title}
      </Button>
      {!jump && edges.length > 0 && <div class="cg-branches">{edges.map(e => branch(e.to - 1, e.label ?? ""))}</div>}
    </div>;
  }
  return <div class="cg-map" ref={pane}>{branch(0)}</div>;
}

export function GuideCard({ guide, title, root, link }: Props) {
  const [index, setIndex] = useState(0), [large, setLarge] = useState(false);
  const [mode, setMode] = useState<Mode>("Diff");
  const history = useRef<number[]>([]), fields = useRef<HTMLDivElement>(null);
  const { items } = guide, item = items[index]!, flow = guide.kind === "flow";
  const step = guide.kind === "function" ? guide.items[index]! : undefined;
  const patch = guide.kind === "patch" ? guide.items[index]! : undefined;
  const ref = patch?.file ?? (flow ? guide.items[index]!.ref : guide.ref) ?? "";
  const { file, line } = guideLocation(ref, root);
  const at = guide.kind === "function" ? guide.startLine + step!.line - 1 : patch?.lines.find(l => l.n !== undefined)?.n ?? line;
  const select = (i: number, remember = true) => {
    if (!items[i] || i === index) return;
    if (flow && remember) { history.current.push(index); if (history.current.length > 100) history.current.shift(); }
    setIndex(i);
  };
  useLayoutEffect(() => reveal(fields.current, "[aria-current]"), [index, large]);
  const ready = useGrammar(patch?.file ?? file ?? ref);
  const rows = useMemo(() => {
    if (patch) return diffRows(patch.lines, patch.file, mode);
    if (guide.kind !== "function") return [];
    const parts = syntax(guide.lines.join("\n"), file ?? ref);
    return guide.lines.map((text, j): SourceRow => ({ kind: "ctx", text, n: guide.startLine + j, tokens: parts[j]! }));
  }, [guide, patch, mode, file, ref, ready]);
  const targets = useMemo(() => {
    const map = new Map<number, number>();
    if (guide.kind === "function") guide.items.forEach((s, i) => {
      for (let n = s.line; n <= (s.end ?? s.line); n++) if (!map.has(n)) map.set(n, i);
    });
    return map;
  }, [guide]);
  const name = (i: number) => guide.kind === "struct" ? guide.items[i]!.name : guide.items[i]!.title;
  const field = guide.kind === "struct" ? guide.items[index] : undefined;
  const path = file && link ? <a class="cg-path" title={"Open " + file} href={link(file, at)} onClick={() => setLarge(false)}>
    <span dir="rtl"><bdi dir="ltr">{file}</bdi></span>{at && <b>:{at}</b>}<Icon name="external" size={12} />
  </a> : <span class="cg-path">{ref || (patch ? "Patch" : "Source")}</span>;
  const body = <div class="cg-body" onKeyDown={e => {
    if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !flow) {
      e.preventDefault(); select(index + (e.key === "ArrowLeft" ? -1 : 1));
    }
  }}>
    {guide.summary && <p class="cg-summary">{guide.summary}</p>}
    {ref && !patch && !step && <div class="cg-file">{path}</div>}
    {(patch || step) && <Source key={patch ? index + mode : "trace"} rows={rows} targets={targets} select={select}
      active={step && [step.line, step.end ?? step.line]} mode={patch && mode} header={patch?.header} path={path}>
      {patch && <div class="cg-modes">
        <Segmented<Mode> label="Patch view" value={mode} options={[["Diff", "Diff"], ["Before", "Before"], ["After", "After"]]} onChange={setMode} />
        <b>+{patch.adds}</b><b>−{patch.dels}</b>
      </div>}
    </Source>}
    {guide.kind === "struct" && <div class="cg-fields" ref={fields}>{guide.items.map((f, j) =>
      <button type="button" key={j} onClick={() => select(j)} aria-current={j === index ? "step" : undefined}>
        <code>{f.name}</code><code>{tokens(syntax(f.type, file ?? ref)[0]!)}</code>
      </button>)}</div>}
    {flow && <Flow guide={guide} index={index} select={select} />}
    <div class="cg-nav">
      {items.length > 1 ? <>
        <span>{index + 1} / {items.length}</span>
        <select aria-label="Jump to step" value={index} onChange={e => select(e.currentTarget.selectedIndex)}>
          {items.map((_, j) => <option key={j} value={j}>{name(j)}</option>)}
        </select>
        <IconButton icon={flow ? "undo" : "chevron-left"} label={flow ? "Back" : "Previous step"} disabled={flow ? !history.current.length : index === 0}
          onClick={() => select(flow ? history.current.pop()! : index - 1, false)} />
        <IconButton icon={flow ? "home" : "chevron-right"} label={flow ? "Start" : "Next step"} disabled={flow ? index === 0 : index === items.length - 1}
          onClick={() => select(flow ? 0 : index + 1)} />
      </> : <strong>{name(index)}</strong>}
    </div>
    <div class="cg-detail" aria-live="polite" aria-atomic="true">
      <p>{item.why}</p>
      {step?.state && <div><span>State</span><code>{step.state}</code></div>}
      {field?.example && <div><span>Example</span><code>{field.example}</code></div>}
      {field?.usedBy && <div><span>Used by</span><code>{field.usedBy}</code></div>}
      {flow && <div class="cg-choices">{guide.edges.filter(e => e.from === index + 1).map(e =>
        <Button sm onClick={() => select(e.to - 1)}>{e.label ?? "Next"} <Icon name="arrow-right" size={13} />{guide.items[e.to - 1]!.title}</Button>)}</div>}
    </div>
  </div>;
  return <div class="widget cg">
    <div class="widget-head"><Icon name={flow ? "branch" : "code"} size={16} /><b>{title}</b>
      <IconButton icon="maximize" label="Open large" onClick={() => setLarge(true)} />
    </div>
    {body}
    {large && <Sheet large scrollable title={title} onClose={() => setLarge(false)}>{body}</Sheet>}
  </div>;
}
