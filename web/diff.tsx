import { useState } from "preact/hooks";
import { parseDiff, type Hunk, type Line } from "../shared/diffparse.ts";
import { Icon } from "./icons.tsx";
import { useWrap } from "./prefs.ts";
import { tokenize } from "./tokenize.ts";
import { Badge, Button, Notice, type Tone } from "./ui.tsx";

export { parseDiff, type FileDiff } from "../shared/diffparse.ts";

/**
 * A diff line's text: syntax colours (when `syn`), with the changed span (if any) emphasised on top. The whole line is tokenised first, so a
 * string that straddles the changed part is not cut in two; tokens are then split only where the emphasis starts or stops.
 */
export function LineText({ l, syn }: { l: Line; syn?: boolean }) {
  if (!syn) {
    if (!l.hl) return <>{l.text}</>;
    return <>{l.text.slice(0, l.hl[0])}<mark class="dw">{l.text.slice(l.hl[0], l.hl[1])}</mark>{l.text.slice(l.hl[1])}</>;
  }
  const [hs, he] = l.hl ?? [-1, -1];
  let pos = 0;
  return <>{tokenize(l.text).flatMap((t, i) => {
    const a = pos, b = pos + t.v.length; pos = b;
    const cuts = [a, ...(hs > a && hs < b ? [hs] : []), ...(he > a && he < b ? [he] : []), b];
    return cuts.slice(0, -1).map((from, k) => {
      const to = cuts[k + 1]!, text = t.v.slice(from - a, to - a);
      const node = t.t ? <span class={"tk-" + t.t}>{text}</span> : <>{text}</>;
      return l.hl && from >= hs && to <= he ? <mark class="dw" key={i + "." + k}>{node}</mark> : <span class="tkw" key={i + "." + k}>{node}</span>;
    });
  })}</>;
}

const MAX_LINES = 4000;
const STATUS_TONE: Record<string, Tone> = { added: "ok", deleted: "danger", renamed: "accent", modified: "warn" };

const SYNTAX_MAX_LINES = 1500; // colouring is skipped for very large diffs to keep phones quick

function Unified({ hunks, syn, onLine }: { hunks: Hunk[]; syn: boolean; onLine?: (n: number) => void }) {
  return (
    <div class="dtable" role="table">
      {hunks.map((h, i) => (
        <div key={i}>
          <div class="dhunk">{h.header}</div>
          {h.lines.map((l, j) => {
            const target = l.n ?? l.o;
            return (
              <div class={"dl " + l.kind} key={j}>
                {onLine && target ? (
                  <>
                    <button type="button" class="dn dn-btn" aria-label={`Open line ${target} in editor`} title={`Edit at line ${target}`} onClick={() => onLine(target)}>{l.o ?? ""}</button>
                    <button type="button" class="dn dn-btn" aria-label={`Open line ${target} in editor`} title={`Edit at line ${target}`} onClick={() => onLine(target)}>{l.n ?? ""}</button>
                  </>
                ) : (
                  <><span class="dn">{l.o ?? ""}</span><span class="dn">{l.n ?? ""}</span></>
                )}
                <span class="ds">{l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}</span>
                <span class="dt"><LineText l={l} syn={syn} /></span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** Side-by-side: pairs consecutive deletions with additions. */
function Split({ hunks, syn, onLine }: { hunks: Hunk[]; syn: boolean; onLine?: (n: number) => void }) {
  return (
    <div class="dtable split">
      {hunks.map((h, i) => {
        const rows: [Line | null, Line | null][] = [];
        for (let k = 0; k < h.lines.length; ) {
          const l = h.lines[k]!;
          if (l.kind === "ctx") { rows.push([l, l]); k++; }
          else if (l.kind === "meta") { k++; }
          else {
            const dels: Line[] = [], adds: Line[] = [];
            while (h.lines[k]?.kind === "del") dels.push(h.lines[k++]!);
            while (h.lines[k]?.kind === "add") adds.push(h.lines[k++]!);
            for (let r = 0; r < Math.max(dels.length, adds.length); r++) rows.push([dels[r] ?? null, adds[r] ?? null]);
          }
        }
        return (
          <div key={i}>
            <div class="dhunk">{h.header}</div>
            {rows.map(([a, b], j) => (
              <div class="dl2" key={j}>
                <div class={"dl half " + (a && a.kind === "del" ? "del" : a ? "ctx" : "empty")}>
                  {onLine && (a?.n ?? a?.o) ? <button type="button" class="dn dn-btn" aria-label={`Open line ${a!.n ?? a!.o} in editor`} onClick={() => onLine((a!.n ?? a!.o)!)}>{a?.o ?? ""}</button> : <span class="dn">{a?.o ?? ""}</span>}
                  <span class="dt">{a ? <LineText l={a} syn={syn} /> : ""}</span>
                </div>
                <div class={"dl half " + (b && b.kind === "add" ? "add" : b ? "ctx" : "empty")}>
                  {onLine && b?.n ? <button type="button" class="dn dn-btn" aria-label={`Open line ${b.n} in editor`} onClick={() => onLine(b.n!)}>{b.n}</button> : <span class="dn">{b?.n ?? ""}</span>}
                  <span class="dt">{b ? <LineText l={b} syn={syn} /> : ""}</span>
                </div>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** `extra` may supply a richer view for a file git shows only as binary (an image's before/after); return null to keep the plain note. */
export function DiffView({ diff, truncated, onOpenFile, onSelectLine, extra }: {
  diff: string; truncated?: boolean; onOpenFile?: (p: string) => void; onSelectLine?: (path: string, line: number) => void;
  extra?: (f: { path: string; status: string }) => preact.ComponentChildren;
}) {
  const files = parseDiff(diff);
  const [split, setSplit] = useState(false);
  const [wrap, setWrap] = useWrap();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  if (!diff.trim()) return <p class="faint small pad">No changes.</p>;
  let budget = MAX_LINES;
  const adds = files.reduce((a, f) => a + f.adds, 0), dels = files.reduce((a, f) => a + f.dels, 0);
  return (
    <div class={"diffview" + (wrap ? " wrap" : "")}>
      <div class="dsummary">
        <span>{files.length} file{files.length === 1 ? "" : "s"} <b class="add-c">+{adds}</b> <b class="del-c">-{dels}</b></span>
        <span class="cluster">
          <Button sm ghost aria-pressed={wrap} class={wrap ? "btn-on" : ""} onClick={() => setWrap(!wrap)}>Wrap lines</Button>
          <Button sm class="desk-only" onClick={() => setSplit(!split)}>{split ? "Unified" : "Split"}</Button>
        </span>
      </div>
      {truncated && <Notice tone="warn">Diff was truncated (too large).</Notice>}
      {files.map((f) => {
        const lines = f.hunks.reduce((a, h) => a + h.lines.length, 0);
        const show = !collapsed[f.path] && budget > 0;
        budget -= lines;
        return (
          <section class="dfile" key={f.path}>
            <header class="dfhead" onClick={() => setCollapsed({ ...collapsed, [f.path]: !collapsed[f.path] })}>
              <Icon name={collapsed[f.path] ? "chevron-right" : "chevron-down"} size={16} />
              <span class="dpath">{f.path}</span>
              <Badge tone={STATUS_TONE[f.status] ?? "neutral"}>{f.status}</Badge>
              <span class="dcount"><b class="add-c">+{f.adds}</b> <b class="del-c">-{f.dels}</b></span>
            </header>
            {show && (f.binary ? (extra?.(f) ?? <p class="faint small pad">Binary or large file not shown.</p>) : (
              <div class="dscroll">{split
                ? <Split hunks={f.hunks} syn={lines <= SYNTAX_MAX_LINES} onLine={onSelectLine ? (ln) => onSelectLine(f.path, ln) : undefined} />
                : <Unified hunks={f.hunks} syn={lines <= SYNTAX_MAX_LINES} onLine={onSelectLine ? (ln) => onSelectLine(f.path, ln) : undefined} />}</div>
            ))}
            {show && onOpenFile && f.status !== "deleted" && <Button sm link onClick={() => onOpenFile(f.path)}>View file</Button>}
            {!show && !collapsed[f.path] && <p class="faint small pad">Hidden: diff is very large. Collapse other files to see this one.</p>}
          </section>
        );
      })}
    </div>
  );
}
