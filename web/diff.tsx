import { useState } from "preact/hooks";
import { Icon } from "./icons.tsx";
import { useWrap } from "./prefs.ts";
import { Badge, Button, Notice, type Tone } from "./ui.tsx";

type Line = { kind: "ctx" | "add" | "del" | "meta"; text: string; o?: number; n?: number };
type Hunk = { header: string; lines: Line[] };
export type FileDiff = { path: string; oldPath: string; status: string; adds: number; dels: number; binary: boolean; hunks: Hunk[] };

/** Parses `git diff` unified output. Pure string handling; the result is rendered as text nodes only. */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let f: FileDiff | null = null, h: Hunk | null = null, o = 0, n = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
      f = { path: m?.[2] ?? raw.slice(11), oldPath: m?.[1] ?? "", status: "modified", adds: 0, dels: 0, binary: false, hunks: [] };
      files.push(f); h = null; continue;
    }
    if (!f) continue;
    if (raw.startsWith("new file mode")) f.status = "added";
    else if (raw.startsWith("deleted file mode")) f.status = "deleted";
    else if (raw.startsWith("rename from ")) { f.status = "renamed"; f.oldPath = raw.slice(12); }
    else if (raw.startsWith("Binary files") || raw.startsWith("Binary or large")) f.binary = true;
    else if (raw.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
      o = m ? +m[1]! : 0; n = m ? +m[2]! : 0;
      h = { header: raw, lines: [] }; f.hunks.push(h);
    } else if (h) {
      if (raw.startsWith("+")) { h.lines.push({ kind: "add", text: raw.slice(1), n: n++ }); f.adds++; }
      else if (raw.startsWith("-")) { h.lines.push({ kind: "del", text: raw.slice(1), o: o++ }); f.dels++; }
      else if (raw.startsWith(" ")) h.lines.push({ kind: "ctx", text: raw.slice(1), o: o++, n: n++ });
      else if (raw.startsWith("\\")) h.lines.push({ kind: "meta", text: raw });
    }
  }
  return files;
}

const MAX_LINES = 4000;
const STATUS_TONE: Record<string, Tone> = { added: "ok", deleted: "danger", renamed: "accent", modified: "warn" };

function Unified({ hunks }: { hunks: Hunk[] }) {
  return (
    <div class="dtable" role="table">
      {hunks.map((h, i) => (
        <div key={i}>
          <div class="dhunk">{h.header}</div>
          {h.lines.map((l, j) => (
            <div class={"dl " + l.kind} key={j}>
              <span class="dn">{l.o ?? ""}</span><span class="dn">{l.n ?? ""}</span>
              <span class="ds">{l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}</span>
              <span class="dt">{l.text}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Side-by-side: pairs consecutive deletions with additions. */
function Split({ hunks }: { hunks: Hunk[] }) {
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
                  <span class="dn">{a?.o ?? ""}</span><span class="dt">{a?.text ?? ""}</span>
                </div>
                <div class={"dl half " + (b && b.kind === "add" ? "add" : b ? "ctx" : "empty")}>
                  <span class="dn">{b?.n ?? ""}</span><span class="dt">{b?.text ?? ""}</span>
                </div>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function DiffView({ diff, truncated, onOpenFile }: { diff: string; truncated?: boolean; onOpenFile?: (p: string) => void }) {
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
            {show && (f.binary ? <p class="faint small pad">Binary or large file not shown.</p> : (
              <div class="dscroll">{split ? <Split hunks={f.hunks} /> : <Unified hunks={f.hunks} />}</div>
            ))}
            {show && onOpenFile && f.status !== "deleted" && <Button sm link onClick={() => onOpenFile(f.path)}>View file</Button>}
            {!show && !collapsed[f.path] && <p class="faint small pad">Hidden: diff is very large. Collapse other files to see this one.</p>}
          </section>
        );
      })}
    </div>
  );
}
