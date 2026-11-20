// Editing a file of a patch under review by hand. The file opens as the patch leaves it; saving sends it to the device in chunks
// and the device turns it into a new revision of the patch (made in a private index, never in your working tree).
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, basicSetup } from "codemirror";
import { indentWithTab } from "@codemirror/commands";
import { keymap } from "@codemirror/view";
import { openSearchPanel } from "@codemirror/search";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { cpp } from "@codemirror/lang-cpp";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { sql } from "@codemirror/lang-sql";
import { java } from "@codemirror/lang-java";
import { go } from "@codemirror/lang-go";
import { php } from "@codemirror/lang-php";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ContinuousProposal, ContinuousTaskSummary } from "../shared/continuous.ts";
import { rpc, toast } from "./api.ts";
import { Icon } from "./icons.tsx";
import { useFlag } from "./prefs.ts";
import { Button, ErrorBox, Spinner } from "./ui.tsx";

type Loaded = { file: string; exists: boolean; content: string; revision: number };
const MAX = 2 * 1024 * 1024;

function languageForFile(file: string): { name: string; extension: Extension } {
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  if (["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"].includes(ext)) {
    return { name: ext.includes("ts") ? "TypeScript" : "JavaScript", extension: javascript({ jsx: ext.endsWith("x"), typescript: ext.includes("ts") }) };
  }
  if (ext === "json" || ext === "jsonc") return { name: "JSON", extension: json() };
  if (["html", "htm"].includes(ext)) return { name: "HTML", extension: html() };
  if (ext === "css") return { name: "CSS", extension: css() };
  if (["md", "markdown", "mdx"].includes(ext)) return { name: "Markdown", extension: markdown() };
  if (ext === "py" || ext === "pyi") return { name: "Python", extension: python() };
  if (ext === "rs") return { name: "Rust", extension: rust() };
  if (["c", "h", "cc", "hh", "cpp", "hpp", "cxx", "hxx", "mm"].includes(ext)) return { name: "C / C++", extension: cpp() };
  if (["yaml", "yml"].includes(ext)) return { name: "YAML", extension: yaml() };
  if (["xml", "svg"].includes(ext)) return { name: "XML", extension: xml() };
  if (["sql", "mysql", "pgsql"].includes(ext)) return { name: "SQL", extension: sql() };
  if (ext === "java") return { name: "Java", extension: java() };
  if (ext === "go") return { name: "Go", extension: go() };
  if (ext === "php") return { name: "PHP", extension: php() };
  return { name: "Plain text", extension: [] };
}

const editorTheme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "var(--bg)", fontSize: "13px" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.55", overflow: "auto" },
  ".cm-content": { padding: "10px 12px", caretColor: "var(--accent)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "var(--surface)", color: "var(--text-3)", border: "none", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--surface-2) 55%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--surface-2)", color: "var(--text)" },
  ".cm-selectionBackground": { backgroundColor: "var(--accent-soft) !important" },
  "&.cm-focused .cm-selectionBackground": { backgroundColor: "var(--accent-soft) !important" },
  ".cm-tooltip": { backgroundColor: "var(--surface)", color: "var(--text)", border: "1px solid var(--border-strong)" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--accent-soft)", color: "var(--text)" },
  ".cm-panels": { backgroundColor: "var(--surface)", color: "var(--text)" },
}, { dark: true });

function randomId() { const b = crypto.getRandomValues(new Uint8Array(8)); return [...b].map((x) => x.toString(16).padStart(2, "0")).join(""); }
function toBase64(bytes: Uint8Array) { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); }

/** Sends content in 12 KiB chunks (a dashboard request is at most 16 KiB) and returns the upload's id. */
async function upload(devId: string, bytes: Uint8Array) {
  const encoded = toBase64(bytes), size = 12 * 1024;
  const parts = encoded.length ? Array.from({ length: Math.ceil(encoded.length / size) }, (_, i) => encoded.slice(i * size, (i + 1) * size)) : [""];
  const id = randomId();
  let next = 0;
  const worker = async () => { while (next < parts.length) { const seq = next++; await rpc(devId, "continuous.edit.upload", { upload: id, seq, total: parts.length, data: parts[seq] }); } };
  await Promise.all(Array.from({ length: Math.min(4, parts.length) }, worker));
  return id;
}

export function EditFileScreen({ devId, task, proposal, revision, file, onClose, onSaved }: {
  devId: string; task: ContinuousTaskSummary; proposal: ContinuousProposal; revision: number; file: string; onClose: () => void; onSaved: (result: unknown) => void;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [wrap, setWrap] = useFlag("editWrap", false);
  const mount = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const wrapping = useRef(new Compartment());
  const language = languageForFile(file);
  const dirty = !!loaded && text !== loaded.content;

  const load = () => {
    setError(""); setLoaded(null);
    rpc<Loaded>(devId, "continuous.patch.file", { task: task.id, proposal: proposal.id, file })
      .then((r) => { setLoaded(r); setText(r.content); }, (e) => setError((e as Error).message));
  };
  useEffect(load, [file]);
  useEffect(() => { const o = document.body.style.overflow; document.body.style.overflow = "hidden"; return () => { document.body.style.overflow = o; }; }, []);

  useEffect(() => {
    if (!loaded || !mount.current) return;
    const view = new EditorView({
      state: EditorState.create({
        doc: loaded.content,
        extensions: [
          basicSetup,
          language.extension,
          EditorState.tabSize.of(2),
          wrapping.current.of(wrap ? EditorView.lineWrapping : []),
          keymap.of([indentWithTab]),
          editorTheme,
          EditorView.updateListener.of((update) => { if (update.docChanged) setText(update.state.doc.toString()); }),
        ],
      }),
      parent: mount.current,
    });
    editor.current = view;
    return () => { view.destroy(); if (editor.current === view) editor.current = null; };
  }, [loaded?.file]);
  useEffect(() => {
    if (editor.current) editor.current.dispatch({ effects: wrapping.current.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap]);
  useEffect(() => {
    const view = editor.current;
    if (view && view.state.doc.toString() !== text) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, [text]);

  const close = () => { if (!dirty || confirm("Discard your changes to this file?")) onClose(); };
  const save = async () => {
    if (!dirty || saving) return;
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > MAX) { toast("Files up to 2 MiB can be edited here", true); return; }
    setSaving(true);
    try {
      const id = await upload(devId, bytes);
      const result = await rpc(devId, "continuous.patch.edit", { task: task.id, proposal: proposal.id, file, upload: id, revision });
      toast(`Saved as revision ${revision + 1}`);
      onSaved(result);
    } catch (e) { toast((e as Error).message, true); }
    finally { setSaving(false); }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); return; }
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
  };

  const slash = file.lastIndexOf("/");
  const lines = text.split("\n").length;
  return (
    <div class="pe-screen" role="dialog" aria-modal="true" aria-label={`Edit ${file}`} onKeyDown={onKey}>
      <header class="pe-head">
        <Button sm ghost onClick={close}>Cancel</Button>
        <div class="pe-title">
          <span class="truncate mono small">{slash > 0 && <span class="faint">{file.slice(0, slash + 1)}</span>}<b>{file.slice(slash + 1)}</b></span>
          <span class="faint xs">Revision {revision} · saving makes revision {revision + 1}</span>
        </div>
        <Button sm primary disabled={!dirty || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>
      </header>
      {error ? <div class="pad"><ErrorBox msg={error} retry={load} /></div>
        : !loaded ? <div class="pe-wait"><Spinner /></div>
        : <>
          {!loaded.exists && <p class="pe-note small">This file does not exist in this revision. Saving creates it.</p>}
          <div class="pe-editor" ref={mount} aria-label={`Contents of ${file}`} />
          <footer class="pe-foot">
            <span class="faint xs"><b>{language.name}</b> · {lines} line{lines === 1 ? "" : "s"}{dirty ? " · unsaved changes" : ""}</span>
            <span class="pe-foot-actions">
              <Button sm ghost onClick={() => editor.current && openSearchPanel(editor.current)}><Icon name="search" size={14} />Find</Button>
              {dirty && <Button sm ghost onClick={() => setText(loaded.content)}><Icon name="undo" size={14} />Undo all</Button>}
              <Button sm ghost aria-pressed={wrap} class={wrap ? "btn-on" : ""} onClick={() => setWrap(!wrap)}>Wrap</Button>
            </span>
          </footer>
        </>}
    </div>
  );
}
