import { indentWithTab } from "@codemirror/commands";
import { Compartment, EditorState, StateEffect, StateField } from "@codemirror/state";
import { openSearchPanel } from "@codemirror/search";
import { Decoration, type DecorationSet, EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { fmtSize } from "./api.ts";
import { parseDiff } from "../shared/diffparse.ts";
import { Icon } from "./icons.tsx";
import { dorokoHighlight, extractSymbols, languageForFile, type IdeSymbol } from "./lang.ts";
import { useFlag, useWrap } from "./prefs.ts";
import { Badge, Button, Empty, Sheet } from "./ui.tsx";

const KEYWORDS = new Set(("abstract as async await break case catch class const continue def default defer del delete do elif else enum except export extends " +
  "false fn final finally for from func function go if impl import in instanceof interface is lambda let match mod mut namespace new nil none null of override pass " +
  "private protected pub public raise return self static struct super switch this throw true try type typeof use var void while with yield").split(" "));

type Tok = { t: "c" | "s" | "n" | "k" | ""; v: string };

/** Tiny language-agnostic tokenizer (comments, strings, numbers, keywords). Used by DiffView for fast line coloring. */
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

export type FileContent = { path: string; binary: boolean; size: number; mtimeMs?: number; truncated?: boolean; content: string };

type GitMarkMap = Map<number, "add" | "mod">;
function computeGitMarks(diff?: string): GitMarkMap {
  const out: GitMarkMap = new Map();
  if (!diff) return out;
  const files = parseDiff(diff);
  for (const f of files) {
    for (const h of f.hunks) {
      let sawDel = false;
      for (const l of h.lines) {
        if (l.kind === "del") { sawDel = true; continue; }
        if (l.kind === "add" && l.n) {
          out.set(l.n, sawDel ? "mod" : "add");
          continue;
        }
        sawDel = false;
      }
    }
  }
  return out;
}

const setGitMarks = StateEffect.define<GitMarkMap>();
const gitMarksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setGitMarks)) {
        const ranges = [];
        for (const [ln, kind] of e.value) {
          if (ln >= 1 && ln <= tr.state.doc.lines) {
            ranges.push(Decoration.line({ class: kind === "add" ? "cm-git-add" : "cm-git-mod" }).range(tr.state.doc.line(ln).from));
          }
        }
        deco = Decoration.set(ranges, true);
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const setTargetLine = StateEffect.define<number>();
const targetLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setTargetLine)) {
        if (e.value >= 1 && e.value <= tr.state.doc.lines) {
          const line = tr.state.doc.line(e.value);
          deco = Decoration.set([Decoration.line({ class: "cm-target-line" }).range(line.from)]);
        } else {
          deco = Decoration.none;
        }
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const SYMBOL_LABEL: Record<IdeSymbol["kind"], string> = {
  heading: "H", function: "fn", class: "cls", interface: "int", type: "type", key: "key",
};

const isPhonePointer = () => typeof matchMedia === "function" && (matchMedia("(pointer: coarse)").matches || matchMedia("(max-width: 899px)").matches);

/** Lightweight canvas minimap synced to CodeMirror's scrollDOM and document lines. */
function CodeMinimap({ view, docText, cursorLine, targetLine, gitMarks }: {
  view: EditorView | null; docText: string; cursorLine: number; targetLine?: number; gitMarks?: GitMarkMap;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);

  const syncSlider = useCallback(() => {
    const v = view, box = boxRef.current, slider = sliderRef.current;
    if (!v || !box || !slider) return;
    const sc = v.scrollDOM;
    const totalH = sc.scrollHeight || 1;
    const visH = sc.clientHeight || 1;
    const boxH = box.clientHeight || 1;
    const lines = v.state.doc.lines;
    const contentH = Math.min(boxH, Math.max(12, lines * 3));
    const ratio = Math.min(1, visH / totalH);
    const sh = Math.max(16, Math.round(contentH * ratio));
    const maxTop = Math.max(0, contentH - sh);
    const scrollFrac = totalH > visH ? sc.scrollTop / (totalH - visH) : 0;
    const top = Math.round(maxTop * Math.max(0, Math.min(1, scrollFrac)));
    slider.style.top = `${top}px`;
    slider.style.height = `${sh}px`;
  }, [view]);

  const draw = useCallback(() => {
    const box = boxRef.current, canvas = canvasRef.current;
    if (!box || !canvas) return;
    const w = box.clientWidth, h = box.clientHeight;
    if (w <= 0 || h <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const cs = getComputedStyle(box);
    const cNormal = cs.getPropertyValue("--text-3").trim() || "#87909d";
    const cKw = cs.getPropertyValue("--tk-keyword").trim() || "#f2868c";
    const cStr = cs.getPropertyValue("--tk-string").trim() || "#7fd6a8";
    const cCom = cs.getPropertyValue("--tk-comment").trim() || "#87909d";
    const cAcc = cs.getPropertyValue("--accent").trim() || "#7b96ff";
    const cWarn = cs.getPropertyValue("--warn").trim() || "#e5a93b";
    const cOk = cs.getPropertyValue("--ok").trim() || "#4cc38a";

    const lines = docText.split("\n");
    const n = lines.length;
    const step = n * 3 <= h ? 3 : Math.max(1, h / n);
    const barH = step >= 2.5 ? 2 : 1;
    const padX = 5;
    const maxW = Math.max(10, w - padX * 2);
    const maxSamples = Math.min(n, Math.floor(h));
    const stride = n > maxSamples ? n / maxSamples : 1;

    for (let s = 0; s < (stride === 1 ? n : maxSamples); s++) {
      const idx = stride === 1 ? s : Math.floor(s * stride);
      const raw = lines[idx] ?? "";
      const y = Math.floor(idx * step);
      if (y >= h) break;
      const lineNum = idx + 1;
      const gKind = gitMarks?.get(lineNum);
      if (gKind) {
        ctx.fillStyle = gKind === "add" ? cOk : cWarn;
        ctx.globalAlpha = 0.85;
        ctx.fillRect(0, y, 3, Math.max(2, barH + 1));
      }
      if (lineNum === targetLine) {
        ctx.fillStyle = cWarn;
        ctx.globalAlpha = 0.45;
        ctx.fillRect(0, y, w, Math.max(2, barH + 1));
      } else if (lineNum === cursorLine) {
        ctx.fillStyle = cAcc;
        ctx.globalAlpha = 0.35;
        ctx.fillRect(0, y, w, Math.max(2, barH + 1));
      }
      const trimmed = raw.trimStart();
      if (!trimmed) continue;
      const indent = Math.min(24, raw.length - trimmed.length);
      const x = padX + Math.round((indent / 80) * maxW);
      const len = Math.max(2, Math.min(maxW - (x - padX), Math.round((trimmed.length / 95) * maxW)));
      if (/^(\/\/|#|\/\*|\*|--)/.test(trimmed)) { ctx.fillStyle = cCom; ctx.globalAlpha = 0.45; }
      else if (/^(import|export|function|class|const|let|var|return|if|else|for|while|def|fn|pub|type|interface|struct)\b/.test(trimmed)) { ctx.fillStyle = cKw; ctx.globalAlpha = 0.72; }
      else if (/["'`]/.test(trimmed)) { ctx.fillStyle = cStr; ctx.globalAlpha = 0.65; }
      else { ctx.fillStyle = cNormal; ctx.globalAlpha = 0.55; }
      ctx.fillRect(x, y, len, barH);
    }
    ctx.globalAlpha = 1;
    syncSlider();
  }, [docText, cursorLine, targetLine, gitMarks, syncSlider]);

  useEffect(() => {
    draw();
  }, [draw]);

  useEffect(() => {
    const v = view, box = boxRef.current;
    if (!v || !box) return;
    const sc = v.scrollDOM;
    const onScroll = () => syncSlider();
    sc.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => { draw(); syncSlider(); });
    ro.observe(box);
    ro.observe(sc);
    return () => { sc.removeEventListener("scroll", onScroll); ro.disconnect(); };
  }, [view, draw, syncSlider]);

  const scrub = (clientY: number) => {
    const v = view, box = boxRef.current;
    if (!v || !box) return;
    const rect = box.getBoundingClientRect();
    const lines = v.state.doc.lines;
    const contentH = Math.min(rect.height, Math.max(12, lines * 3));
    const frac = Math.max(0, Math.min(1, (clientY - rect.top) / contentH));
    const sc = v.scrollDOM;
    const targetTop = frac * Math.max(0, sc.scrollHeight - sc.clientHeight);
    sc.scrollTop = targetTop;
  };

  return (
    <div
      class="ide-minimap"
      ref={boxRef}
      aria-hidden="true"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        scrub(e.clientY);
      }}
      onPointerMove={(e) => {
        if (e.buttons === 1) scrub(e.clientY);
      }}
    >
      <canvas ref={canvasRef} />
      <div class="ide-minimap-slider" ref={sliderRef} />
    </div>
  );
}

export function CodeView({
  file, line, onLine, editable = false, initialEdit, diff, saving = false, onSave, onDirtyChange, onExplainReadOnly,
}: {
  file: FileContent;
  line?: number;
  onLine?: (n: number) => void;
  editable?: boolean;
  initialEdit?: boolean;
  diff?: string;
  saving?: boolean;
  onSave?: (content: string) => Promise<boolean | void> | boolean | void;
  onDirtyChange?: (dirty: boolean) => void;
  onExplainReadOnly?: () => void;
}) {
  const [wrap, setWrap] = useWrap();
  const [minimap, setMinimap] = useFlag("minimap", typeof matchMedia === "function" && matchMedia("(min-width: 760px)").matches);
  const [editMode, setEditMode] = useState(() => editable && (initialEdit ?? !isPhonePointer()));
  const [cmView, setCmView] = useState<EditorView | null>(null);
  const [text, setText] = useState(file.content);
  const [cursor, setCursor] = useState({ line: line || 1, col: 1, lines: file.content.split("\n").length });
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [symbols, setSymbols] = useState<IdeSymbol[]>([]);
  const [gotoOpen, setGotoOpen] = useState(false);
  const [gotoVal, setGotoVal] = useState("");
  const [outlineFilter, setOutlineFilter] = useState("");
  const gitMarks = useMemo(() => computeGitMarks(diff), [diff]);

  const mount = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const wrapComp = useRef(new Compartment());
  const editComp = useRef(new Compartment());
  const langComp = useRef(new Compartment());
  const onLineRef = useRef(onLine);
  onLineRef.current = onLine;
  const lineRef = useRef(line);
  lineRef.current = line;
  const saveRef = useRef<() => void>(() => {});

  const lang = useMemo(() => languageForFile(file.path), [file.path]);
  const canEdit = editable && !file.truncated && !file.binary;
  const activeEdit = canEdit && editMode;
  const dirty = canEdit && text !== file.content;

  useEffect(() => {
    setEditMode(editable && (initialEdit ?? !isPhonePointer()));
  }, [editable, initialEdit, file.path]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty]);

  const doSave = async () => {
    if (!dirty || saving || !onSave) return;
    await onSave(text);
  };
  saveRef.current = () => { void doSave(); };

  // Mount CodeMirror once per file path
  useEffect(() => {
    if (file.binary || !mount.current) return;
    setText(file.content);
    const view = new EditorView({
      state: EditorState.create({
        doc: file.content,
        extensions: [
          basicSetup,
          langComp.current.of(lang.extension),
          EditorState.tabSize.of(2),
          wrapComp.current.of(wrap ? EditorView.lineWrapping : []),
          editComp.current.of([EditorState.readOnly.of(!activeEdit), EditorView.editable.of(activeEdit)]),
          targetLineField,
          gitMarksField,
          dorokoHighlight,
          keymap.of([
            indentWithTab,
            { key: "Mod-s", run: () => { saveRef.current(); return true; } },
            { key: "Mod-g", run: () => { setGotoVal(""); setGotoOpen(true); return true; } },
            { key: "Mod-Shift-o", run: () => { setOutlineFilter(""); setSymbols(extractSymbols(view.state)); setOutlineOpen(true); return true; } },
          ]),
          EditorView.domEventHandlers({
            click(e, v) {
              const target = e.target as HTMLElement | null;
              const gutterEl = target?.closest(".cm-lineNumbers .cm-gutterElement");
              if (!gutterEl || !onLineRef.current) return;
              const n = Number(gutterEl.textContent?.trim());
              if (Number.isInteger(n) && n >= 1 && n <= v.state.doc.lines) {
                onLineRef.current(lineRef.current === n ? 0 : n);
              }
            },
          }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) setText(u.state.doc.toString());
            if (u.selectionSet || u.docChanged) {
              const head = u.state.selection.main.head;
              const ln = u.state.doc.lineAt(head);
              setCursor({ line: ln.number, col: head - ln.from + 1, lines: u.state.doc.lines });
            }
          }),
        ],
      }),
      parent: mount.current,
    });
    viewRef.current = view;
    setCmView(view);
    if (gitMarks.size > 0) view.dispatch({ effects: setGitMarks.of(gitMarks) });
    if (line && line >= 1 && line <= view.state.doc.lines) {
      const pos = view.state.doc.line(line).from;
      view.dispatch({ effects: setTargetLine.of(line), selection: { anchor: pos }, scrollIntoView: true });
      requestAnimationFrame(() => view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) }));
    }
    return () => {
      view.destroy();
      if (viewRef.current === view) { viewRef.current = null; setCmView(null); }
    };
  }, [file.path]);

  // Sync external file content reload when buffer is clean
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== file.content && text === current) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: file.content } });
      setText(file.content);
    } else if (file.content === text && current === file.content) {
      setCursor((c) => ({ ...c, lines: view.state.doc.lines }));
    }
  }, [file.content, file.mtimeMs]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: wrapComp.current.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: langComp.current.reconfigure(lang.extension) });
  }, [lang]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: editComp.current.reconfigure([EditorState.readOnly.of(!activeEdit), EditorView.editable.of(activeEdit)]),
    });
  }, [activeEdit]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: setGitMarks.of(gitMarks) });
  }, [gitMarks]);

  // Scroll & highlight target ?line=N
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (line && line >= 1 && line <= view.state.doc.lines) {
      const pos = view.state.doc.line(line).from;
      view.dispatch({
        effects: [setTargetLine.of(line), EditorView.scrollIntoView(pos, { y: "center" })],
        selection: { anchor: pos },
      });
    } else {
      view.dispatch({ effects: setTargetLine.of(0) });
    }
  }, [line]);

  const jumpToLine = (n: number) => {
    const view = viewRef.current;
    if (!view || n < 1 || n > view.state.doc.lines) return;
    const pos = view.state.doc.line(n).from;
    view.dispatch({
      effects: [setTargetLine.of(n), EditorView.scrollIntoView(pos, { y: "center" })],
      selection: { anchor: pos },
    });
    onLine?.(n);
    view.focus();
  };

  const openOutline = () => {
    if (viewRef.current) setSymbols(extractSymbols(viewRef.current.state));
    setOutlineFilter("");
    setOutlineOpen(true);
  };

  const revert = () => {
    const view = viewRef.current;
    if (!view || !dirty) return;
    if (!confirm("Discard your unsaved changes to this file?")) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: file.content } });
    setText(file.content);
  };

  const shownSymbols = useMemo(() => {
    const q = outlineFilter.trim().toLowerCase();
    return q ? symbols.filter((s) => s.name.toLowerCase().includes(q)) : symbols;
  }, [symbols, outlineFilter]);

  if (file.binary) return <p class="faint small pad">Binary file ({fmtSize(file.size)}) not shown.</p>;

  return (
    <div class="ide-code" data-editable={activeEdit ? "true" : undefined}>
      <div class="ide-codetools">
        <div class="cluster">
          <Button sm ghost icon="search" onClick={() => { if (viewRef.current) { openSearchPanel(viewRef.current); viewRef.current.focus(); } }}>Find</Button>
          <Button sm ghost icon="outline" onClick={openOutline}>Outline</Button>
          <Button sm ghost aria-pressed={wrap} class={wrap ? "btn-on" : ""} onClick={() => setWrap(!wrap)}>Wrap</Button>
          <Button sm ghost aria-pressed={minimap} class={minimap ? "btn-on" : ""} onClick={() => setMinimap(!minimap)}>Map</Button>
        </div>
        <div class="cluster">
          {canEdit ? (
            <>
              {!activeEdit && (
                <Button sm icon="pencil" onClick={() => { setEditMode(true); requestAnimationFrame(() => viewRef.current?.focus()); }}>Edit</Button>
              )}
              {activeEdit && isPhonePointer() && !dirty && (
                <Button sm ghost onClick={() => setEditMode(false)}>Done</Button>
              )}
              {dirty && (
                <>
                  <Button sm ghost icon="undo" disabled={saving} onClick={revert}>Revert</Button>
                  <Button sm primary icon="save" disabled={saving} onClick={() => void doSave()}>{saving ? "Saving…" : "Save"}</Button>
                </>
              )}
            </>
          ) : (
            <button type="button" class="ide-ro-pill" onClick={onExplainReadOnly} title={file.truncated ? "Truncated files cannot be edited" : "Read-only mode"}>
              <Badge tone="neutral">{file.truncated ? "Truncated · read-only" : "Read-only"}</Badge>
            </button>
          )}
        </div>
      </div>

      {file.truncated && (
        <div class="ide-trunc faint xs">Showing the first {fmtSize(file.content.length)} of {fmtSize(file.size)}. Editing is disabled for truncated files.</div>
      )}

      <div class="ide-cm-wrap">
        <div class="ide-cm-host" ref={mount} aria-label={`Editor for ${file.path}`} />
        {minimap && <CodeMinimap view={cmView} docText={text} cursorLine={cursor.line} targetLine={line} gitMarks={gitMarks} />}
      </div>

      <footer class="ide-statusbar">
        <div class="cluster">
          <span class="ide-stat-lang">{lang.name}</span>
          <button type="button" class="ide-stat-btn" onClick={() => { setGotoVal(String(cursor.line)); setGotoOpen(true); }} title="Go to line (Ctrl+G)">
            Ln {cursor.line}, Col {cursor.col} <span class="faint">({cursor.lines} lines)</span>
          </button>
          <span>{fmtSize(file.size)}</span>
        </div>
        <div class="cluster">
          {dirty && <Badge tone="warn">Modified</Badge>}
          {activeEdit && !dirty && <span class="xs faint">Editing</span>}
        </div>
      </footer>

      {outlineOpen && (
        <Sheet title={`Outline · ${file.path.split("/").pop()}`} onClose={() => setOutlineOpen(false)}>
          <input type="search" aria-label="Filter symbols" placeholder="Filter symbols…" value={outlineFilter}
            onInput={(e) => setOutlineFilter((e.currentTarget as HTMLInputElement).value)} />
          {shownSymbols.length === 0 ? (
            <Empty icon="outline" title="No symbols found">{symbols.length ? "Try another filter." : "No functions, classes, headings, or keys detected."}</Empty>
          ) : (
            <div class="list ide-outline-list">
              {shownSymbols.map((s, idx) => (
                <button type="button" class="item ide-outline-row" key={`${s.line}:${s.name}:${idx}`}
                  style={{ paddingLeft: 12 + s.depth * 14 }}
                  onClick={() => { setOutlineOpen(false); jumpToLine(s.line); }}>
                  <span class="item-lead">
                    <span class="ide-sym-kind">{SYMBOL_LABEL[s.kind]}</span>
                    <span class="mono small truncate">{s.name}</span>
                  </span>
                  <span class="item-end mono xs">:{s.line}</span>
                </button>
              ))}
            </div>
          )}
        </Sheet>
      )}

      {gotoOpen && (
        <Sheet title="Go to line" onClose={() => setGotoOpen(false)}>
          <form class="stack" onSubmit={(e) => {
            e.preventDefault();
            const n = Number(gotoVal.trim());
            if (Number.isInteger(n) && n >= 1 && n <= cursor.lines) {
              setGotoOpen(false);
              jumpToLine(n);
            }
          }}>
            <input type="number" min={1} max={cursor.lines} aria-label="Line number" placeholder={`1 – ${cursor.lines}`}
              value={gotoVal} onInput={(e) => setGotoVal((e.currentTarget as HTMLInputElement).value)} autoFocus />
            <Button type="submit" primary block disabled={!gotoVal.trim() || Number(gotoVal) < 1 || Number(gotoVal) > cursor.lines}>
              Jump to line
            </Button>
          </form>
        </Sheet>
      )}
    </div>
  );
}
