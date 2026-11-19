// Editing a file of a patch under review by hand. The file opens as the patch leaves it; saving sends it to the device in chunks
// and the device turns it into a new revision of the patch (made in a private index, never in your working tree).
import { useEffect, useRef, useState } from "preact/hooks";
import type { ContinuousProposal, ContinuousTaskSummary } from "../shared/continuous.ts";
import { rpc, toast } from "./api.ts";
import { Icon } from "./icons.tsx";
import { useFlag } from "./prefs.ts";
import { Button, ErrorBox, Spinner } from "./ui.tsx";

type Loaded = { file: string; exists: boolean; content: string; revision: number };
const MAX = 2 * 1024 * 1024;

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
  const area = useRef<HTMLTextAreaElement>(null);
  const dirty = !!loaded && text !== loaded.content;

  const load = () => {
    setError(""); setLoaded(null);
    rpc<Loaded>(devId, "continuous.patch.file", { task: task.id, proposal: proposal.id, file })
      .then((r) => { setLoaded(r); setText(r.content); }, (e) => setError((e as Error).message));
  };
  useEffect(load, [file]);
  useEffect(() => { const o = document.body.style.overflow; document.body.style.overflow = "hidden"; return () => { document.body.style.overflow = o; }; }, []);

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
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); return; }
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey && e.target === area.current) {
      // indent like the file does (tabs or spaces) instead of leaving the editor
      e.preventDefault();
      const t = area.current!, start = t.selectionStart, end = t.selectionEnd;
      const unit = /^\t/m.test(text) ? "\t" : "  ";
      if (e.shiftKey) {
        const lineStart = text.lastIndexOf("\n", start - 1) + 1;
        const cut = text.startsWith(unit, lineStart) ? unit.length : text[lineStart] === " " ? 1 : 0;
        if (!cut) return;
        const next = text.slice(0, lineStart) + text.slice(lineStart + cut);
        setText(next); requestAnimationFrame(() => t.setSelectionRange(Math.max(lineStart, start - cut), Math.max(lineStart, end - cut)));
      } else {
        const next = text.slice(0, start) + unit + text.slice(end);
        setText(next); requestAnimationFrame(() => t.setSelectionRange(start + unit.length, start + unit.length));
      }
    }
  };

  const slash = file.lastIndexOf("/");
  const lines = text ? text.split("\n").length : 0;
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
          <textarea ref={area} class={"pe-text" + (wrap ? " wrap" : "")} value={text} aria-label={`Contents of ${file}`} spellcheck={false} autocapitalize="off" autocorrect="off" autocomplete="off"
            wrap={wrap ? "soft" : "off"} onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)} />
          <footer class="pe-foot">
            <span class="faint xs">{lines} line{lines === 1 ? "" : "s"}{dirty ? " · unsaved changes" : ""}</span>
            <span class="pe-foot-actions">
              {dirty && <Button sm ghost onClick={() => setText(loaded.content)}><Icon name="undo" size={14} />Undo all</Button>}
              <Button sm ghost aria-pressed={wrap} class={wrap ? "btn-on" : ""} onClick={() => setWrap(!wrap)}>Wrap</Button>
            </span>
          </footer>
        </>}
    </div>
  );
}
