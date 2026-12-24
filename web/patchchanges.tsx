// The Changes tab of a patch review: every file on one page, each collapsible, with "viewed" marks that reset when a file's
// changes differ from what you saw, what changed since the previous revision, and per-file tools (copy, edit, drop, open).
import { Fragment } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { PatchReviewComment } from "../shared/continuous.ts";
import { toast } from "./api.ts";
import { tokenize } from "./tokenize.ts";
import { Icon } from "./icons.tsx";
import { compareRevisions, fingerprint, unifiedRows, type FileChange, type SplitFile } from "./patchmodel.ts";
import { href } from "./router.ts";
import { Badge, Button, Empty, Sheet } from "./ui.tsx";

function Code({ text }: { text: string }) {
  if (text.length > 600) return <>{text}</>; // a minified line is not worth colouring
  return <>{tokenize(text).map((t, i) => (t.t ? <span class={"tk-" + t.t} key={i}>{t.v}</span> : t.v))}</>;
}

type Anchor = { line: number; side: "before" | "after" };
export function PatchDiff({ file, comments, canComment, onAdd, layout, wrap, canEdit, droppedHunks, onHunkDecision }: {
  file: SplitFile; comments: PatchReviewComment[]; canComment: boolean; onAdd: (file: string, line: number, side: "before" | "after", text: string) => Promise<void>; layout: "unified" | "split"; wrap: boolean;
  canEdit: boolean; droppedHunks: number[]; onHunkDecision: (hunk: number, reject: boolean) => void;
}) {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!anchor || !text.trim()) return;
    setBusy(true);
    try { await onAdd(file.path, anchor.line, anchor.side, text.trim()); setAnchor(null); setText(""); }
    catch { /* the page already told the person; the draft stays */ }
    finally { setBusy(false); }
  };
  const colspan = layout === "split" ? 4 : 2;
  const gutter = (line: number | undefined, side: "before" | "after") => line ? (
    <button type="button" class="pr-ln" disabled={!canComment} aria-label={`Comment on ${file.path} line ${line}, ${side === "before" ? "before" : "after"} the change`} title={canComment ? "Add a comment on this line" : "This revision is not taking comments"}
      onClick={() => { setAnchor({ line, side }); setText(""); }}>{line}</button>
  ) : null;
  const extras = (line: number | undefined, side: "before" | "after") => line ? <>
    {comments.filter((c) => c.line === line && c.side === side).map((c) => (
      <tr class="pr-comment" key={c.id}><td colSpan={colspan}><div><b>{side === "before" ? "Before" : "After"} · line {c.line}</b><time>{new Date(c.createdAt).toLocaleString()}</time></div><p>{c.text}</p></td></tr>
    ))}
    {anchor?.line === line && anchor.side === side && (
      <tr class="pr-editor"><td colSpan={colspan}>
        <textarea aria-label={`Comment on ${file.path} line ${line}`} rows={3} maxLength={2000} value={text} autofocus onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)} placeholder={`Comment on line ${line}…`} />
        <div class="pr-editor-actions"><Button sm ghost onClick={() => setAnchor(null)}>Cancel</Button><Button sm primary disabled={busy || !text.trim()} onClick={() => void submit()}>{busy ? "Saving…" : "Add comment"}</Button></div>
      </td></tr>
    )}
  </> : null;
  let hunkIndex = 0;
  const hunkHeader = (text: string, columns: number) => {
    const index = hunkIndex++, rejected = droppedHunks.includes(index);
    return <tr class={"pr-hunk" + (rejected ? " pr-hunk-rejected" : "")} key={`hunk-${index}`}><td colSpan={columns}>
      <div class="pr-hunk-head"><code>{text}</code>{canEdit && <div class="pr-hunk-actions"><span>Hunk {index + 1}</span>
        <Button sm ghost class={!rejected ? "btn-on" : ""} aria-pressed={!rejected} onClick={() => onHunkDecision(index, false)}>Accept</Button>
        <Button sm ghost danger class={rejected ? "btn-on" : ""} aria-pressed={rejected} onClick={() => onHunkDecision(index, true)}>Reject</Button>
      </div>}</div>
    </td></tr>;
  };

  if (layout === "split") return (
    <div class="pr-diff-scroll"><table class={"pr-diff split" + (wrap ? " wrap" : "")} aria-label={`${file.path}, before and after`}>
      <colgroup><col class="n" /><col /><col class="n" /><col /></colgroup>
      <thead><tr><th colSpan={2}>Before</th><th colSpan={2}>After</th></tr></thead>
      <tbody>{file.rows.map((r, i) => r.kind === "hunk" ? hunkHeader(r.hunk ?? "", 4) : (
        <Fragment key={i}>
          <tr class={"pr-row " + r.kind}>
            <td class="g">{gutter(r.oldLine, "before")}</td><td class={"c" + (r.before !== undefined && r.kind !== "context" ? " del" : "")}>{r.before !== undefined && <Code text={r.before} />}</td>
            <td class="g">{gutter(r.newLine, "after")}</td><td class={"c" + (r.after !== undefined && r.kind !== "context" ? " add" : "")}>{r.after !== undefined && <Code text={r.after} />}</td>
          </tr>
          {extras(r.oldLine, "before")}{extras(r.newLine, "after")}
        </Fragment>
      ))}</tbody>
    </table></div>
  );

  return (
    <div class="pr-diff-scroll"><table class={"pr-diff unified" + (wrap ? " wrap" : "")} aria-label={`${file.path}, changes`}>
      <colgroup><col class="n" /><col /></colgroup>
      <tbody>{unifiedRows(file.rows).map((r, i) => r.kind === "hunk" ? hunkHeader(r.text, 2) : (
        <Fragment key={i}>
          <tr class={"pr-row " + r.kind}>
            <td class="g">{gutter(r.line, r.side!)}</td>
            <td class="c"><span class="sign" aria-hidden="true">{r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "}</span><Code text={r.text} /></td>
          </tr>
          {extras(r.line, r.side!)}
        </Fragment>
      ))}</tbody>
    </table></div>
  );
}

const statusLabel: Record<FileChange, string> = { new: "New in this revision", changed: "Changed since the last revision", same: "Same as the last revision" };
const statusShort: Record<FileChange, string> = { new: "new", changed: "changed", same: "same" };

/** The list of changed files: a column on wide screens, a sheet on phones. */
export function FileList({ files, active, onPick, comments, viewed, status }: {
  files: SplitFile[]; active?: string; onPick: (path: string) => void; comments: PatchReviewComment[]; viewed?: Set<string>; status?: Map<string, FileChange>;
}) {
  return (
    <ul class="pr-filelist">
      {files.map((f) => {
        const slash = f.path.lastIndexOf("/"), n = comments.filter((c) => c.file === f.path).length, st = status?.get(f.path);
        return (
          <li key={f.path}>
            <button type="button" class={"pr-file" + (f.path === active ? " on" : "") + (viewed?.has(f.path) ? " seen" : "")} aria-current={f.path === active ? "true" : undefined} onClick={() => onPick(f.path)} title={f.path}>
              <span class="pr-file-name"><b>{viewed?.has(f.path) && <Icon name="check" size={12} class="pr-seen-ico" />}{f.path.slice(slash + 1)}</b>{slash > 0 && <span class="faint xs">{f.path.slice(0, slash)}</span>}</span>
              <span class="pr-counts">
                {st && st !== "same" && <span class={"pr-st " + st} title={statusLabel[st]}>{statusShort[st]}</span>}
                {n > 0 && <span class="pr-ncom" title={`${n} comment${n === 1 ? "" : "s"}`}><Icon name="message" size={12} />{n}</span>}
                <span class="add">+{f.added}</span><span class="del">−{f.removed}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- "viewed" marks, kept per patch in this browser
const viewedKey = (proposalId: string) => `doroko:viewed:${proposalId}`;
function readViewed(proposalId: string): Record<string, string> {
  try { const v = JSON.parse(localStorage.getItem(viewedKey(proposalId)) ?? "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}
function writeViewed(proposalId: string, v: Record<string, string>) { try { localStorage.setItem(viewedKey(proposalId), JSON.stringify(v)); } catch { /* private mode: the marks last for this visit */ } }

const BIG = 600; // rows: a file this long starts collapsed

export type ChangesProps = {
  proposalId: string; files: SplitFile[]; sections: string[]; previous?: { revision: number; files: { path: string; text: string }[] };
  comments: PatchReviewComment[]; canComment: boolean; onAdd: (file: string, line: number, side: "before" | "after", text: string) => Promise<void>;
  canEdit: boolean; onEdit: (path: string) => void; onDrop: (path: string) => void; onDropHunks: (hunks: { file: string; hunk: number }[]) => Promise<void>; wsBase: string[];
  focusFile?: string; split: boolean; setSplit: (v: boolean) => void; wrap: boolean; setWrap: (v: boolean) => void;
};

export function PatchChanges(p: ChangesProps) {
  const { files, sections } = p;
  const prints = useMemo(() => files.map((_, i) => fingerprint(sections[i] ?? "")), [sections]);
  const compare = useMemo(() => p.previous ? compareRevisions(files.map((f, i) => ({ path: f.path, text: sections[i] ?? "" })), p.previous.files) : null, [sections, p.previous]);
  const [marks, setMarks] = useState(() => readViewed(p.proposalId));
  useEffect(() => setMarks(readViewed(p.proposalId)), [p.proposalId]);
  const viewed = useMemo(() => new Set(files.filter((f, i) => marks[f.path] === prints[i]).map((f) => f.path)), [marks, prints]);
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [listOpen, setListOpen] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  const [droppedHunks, setDroppedHunks] = useState<Record<string, number[]>>({});
  const [savingHunks, setSavingHunks] = useState(false);
  const totalHunks = files.reduce((count, file) => count + file.rows.filter((row) => row.kind === "hunk").length, 0);
  const wide = typeof matchMedia === "function" && matchMedia("(min-width: 900px)").matches;
  const isOpen = (f: SplitFile) => open[f.path] ?? (!viewed.has(f.path) && f.rows.length <= BIG);
  const shown = onlyChanged && compare ? files.filter((f) => compare.status.get(f.path) !== "same") : files;
  const selectedHunks = files.flatMap((f) => (droppedHunks[f.path] ?? []).map((hunk) => ({ file: f.path, hunk })));
  const decideHunk = (path: string, hunk: number, reject: boolean) => setDroppedHunks((current) => {
    const indices = new Set(current[path] ?? []);
    if (reject) indices.add(hunk); else indices.delete(hunk);
    const next = { ...current };
    if (indices.size) next[path] = [...indices].sort((a, b) => a - b); else delete next[path];
    return next;
  });
  const applyHunkDecisions = async () => {
    if (!p.canEdit || !selectedHunks.length || selectedHunks.length >= totalHunks || savingHunks) return;
    const count = selectedHunks.length;
    if (!confirm(`Reject ${count} selected hunk${count === 1 ? "" : "s"}? This creates a new patch revision; the changes you keep remain in it.`)) return;
    setSavingHunks(true);
    try { await p.onDropHunks(selectedHunks); setDroppedHunks({}); }
    catch { /* the page reports the device error and keeps the selected hunks marked */ }
    finally { setSavingHunks(false); }
  };

  const setViewed = (path: string, on: boolean) => {
    const i = files.findIndex((f) => f.path === path);
    const next = { ...marks };
    if (on) next[path] = prints[i]!; else delete next[path];
    setMarks(next); writeViewed(p.proposalId, next);
    setOpen({ ...open, [path]: !on }); // a file you have seen folds away; unmarking opens it again
  };
  const jump = (path: string) => {
    setOpen((o) => ({ ...o, [path]: true }));
    setListOpen(false);
    requestAnimationFrame(() => document.getElementById(anchorId(path))?.scrollIntoView({ block: "start", behavior: "smooth" }));
  };
  useEffect(() => { if (p.focusFile && files.some((f) => f.path === p.focusFile)) jump(p.focusFile); }, [p.focusFile]);
  const setAll = (value: boolean) => setOpen(Object.fromEntries(files.map((f) => [f.path, value])));
  const copy = async (text: string, what: string) => { try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast("Could not copy", true); } };

  if (!files.length) return <Empty icon="file" title="No text changes">This revision changes no files that can be shown as text.</Empty>;
  const seenCount = files.filter((f) => viewed.has(f.path)).length;
  const menuFile = menu ? files.find((f) => f.path === menu) : undefined;
  const menuIndex = menuFile ? files.indexOf(menuFile) : -1;

  return (
    <div class="pr-changes">
      <aside class="pr-files-col" aria-label="Changed files"><FileList files={files} comments={p.comments} viewed={viewed} status={compare?.status} onPick={jump} /></aside>
      <div class="pr-diffcol">
        <div class="pr-toolbar" role="toolbar" aria-label="Changes">
          <button type="button" class="pr-progress" onClick={() => setListOpen(true)} aria-label={`Files: ${seenCount} of ${files.length} viewed. Show the list`}>
            <span class="pr-progress-bar" aria-hidden="true"><i style={{ width: `${(seenCount / files.length) * 100}%` }} /></span>
            <span class="small"><b>{seenCount}</b> of {files.length} viewed</span>
            <Icon name="chevron-down" size={14} />
          </button>
          <div class="pr-toolbar-actions">
            {compare && <Button sm ghost aria-pressed={onlyChanged} class={onlyChanged ? "btn-on" : ""} onClick={() => setOnlyChanged(!onlyChanged)} title={`Show only files that changed since revision ${p.previous!.revision}`}>Since rev {p.previous!.revision}</Button>}
            <Button sm ghost aria-pressed={p.wrap} class={p.wrap ? "btn-on" : ""} onClick={() => p.setWrap(!p.wrap)}>Wrap</Button>
            <Button sm ghost class="desk-only" onClick={() => p.setSplit(!p.split)}>{p.split ? "Unified" : "Split"}</Button>
            <Button sm ghost onClick={() => setAll(!files.every((f) => isOpen(f)))} title="Expand or collapse every file">{files.every((f) => isOpen(f)) ? "Collapse all" : "Expand all"}</Button>
          </div>
        </div>
        {selectedHunks.length > 0 && <div class="pr-hunk-reviewbar"><span><b>{selectedHunks.length} hunk{selectedHunks.length === 1 ? "" : "s"} marked to reject</b><small>{selectedHunks.length >= totalHunks ? "Use Reject patch to remove every change." : "The other changes stay in the patch."}</small></span><div>
          <Button sm ghost disabled={savingHunks} onClick={() => setDroppedHunks({})}>Clear</Button>
          <Button sm danger disabled={savingHunks || selectedHunks.length >= totalHunks} onClick={() => void applyHunkDecisions()}>{savingHunks ? "Saving…" : `Apply ${selectedHunks.length === 1 ? "decision" : "decisions"}`}</Button>
        </div></div>}
        {compare && compare.dropped.length > 0 && <p class="pr-dropped faint small">No longer changed since revision {p.previous!.revision}: {compare.dropped.map((d) => <code key={d}>{d}</code>)}</p>}
        {shown.length === 0 && <Empty icon="check" title="Nothing new">Every file is the same as in revision {p.previous?.revision}.</Empty>}
        {shown.map((f) => {
          const i = files.indexOf(f), st = compare?.status.get(f.path), on = isOpen(f), seen = viewed.has(f.path);
          const slash = f.path.lastIndexOf("/");
          const fileComments = p.comments.filter((c) => c.file === f.path);
          return (
            <section class={"pr-fsec" + (seen ? " seen" : "")} id={anchorId(f.path)} key={f.path} aria-label={f.path}>
              <header class="pr-fhead">
                <button type="button" class="pr-ftoggle" aria-expanded={on} onClick={() => setOpen({ ...open, [f.path]: !on })} title={f.path}>
                  <Icon name="chevron-right" size={14} class={"pr-chev" + (on ? " open" : "")} />
                  <span class="pr-fpath">{slash > 0 && <span class="faint">{f.path.slice(0, slash + 1)}</span>}<b>{f.path.slice(slash + 1)}</b></span>
                </button>
                <span class="pr-counts">
                  {st && st !== "same" && <span class={"pr-st " + st} title={statusLabel[st]}>{statusShort[st]}</span>}
                  {fileComments.length > 0 && <span class="pr-ncom"><Icon name="message" size={12} />{fileComments.length}</span>}
                  <span class="add">+{f.added}</span><span class="del">−{f.removed}</span>
                </span>
                <label class="pr-seen" title="Mark as viewed; it folds away until its changes differ">
                  <input type="checkbox" checked={seen} onChange={(e) => setViewed(f.path, (e.currentTarget as HTMLInputElement).checked)} /><span>Viewed</span>
                </label>
                <button type="button" class="btn btn-ghost btn-icon btn-sm pr-fmore" aria-label={`More for ${f.path}`} onClick={() => setMenu(f.path)}><Icon name="more" size={16} /></button>
              </header>
              {on ? <PatchDiff file={f} comments={fileComments} canComment={p.canComment} onAdd={p.onAdd} layout={p.split && wide ? "split" : "unified"} wrap={p.wrap} canEdit={p.canEdit} droppedHunks={droppedHunks[f.path] ?? []} onHunkDecision={(hunk, reject) => decideHunk(f.path, hunk, reject)} />
                : !seen && f.rows.length > BIG && open[f.path] === undefined ? <button type="button" class="pr-fbig" onClick={() => setOpen({ ...open, [f.path]: true })}>Large change ({f.rows.length} lines): show it</button> : null}
            </section>
          );
        })}
      </div>
      {listOpen && <Sheet title={`Changed files · ${files.length}`} onClose={() => setListOpen(false)}><FileList files={files} comments={p.comments} viewed={viewed} status={compare?.status} onPick={jump} /></Sheet>}
      {menuFile && <Sheet title={menuFile.path} onClose={() => setMenu(null)}>
        <div class="menu-list">
          <button type="button" class="menu-item" onClick={() => { setMenu(null); void copy(menuFile.path, "Path"); }}><Icon name="copy" size={16} /><span>Copy path</span></button>
          <button type="button" class="menu-item" onClick={() => { setMenu(null); void copy(sections[menuIndex] ?? "", "This file's diff"); }}><Icon name="changes" size={16} /><span>Copy this file's diff</span></button>
          {p.canEdit && <button type="button" class="menu-item" onClick={() => { setMenu(null); p.onEdit(menuFile.path); }}><Icon name="pencil" size={16} /><span>Edit this file<small class="faint">Your change becomes a new revision of the patch</small></span></button>}
          {p.canEdit && <button type="button" class="menu-item danger" onClick={() => { setMenu(null); p.onDrop(menuFile.path); }}><Icon name="undo" size={16} /><span>Drop the changes to this file<small class="faint">The file goes back to how it is on the base commit</small></span></button>}
          <a class="menu-item" href={href([...p.wsBase, "files"], { view: "file", path: menuFile.path })} onClick={() => setMenu(null)}><Icon name="external" size={16} /><span>Open in Files<small class="faint">The workspace's current file, without this patch</small></span></a>
        </div>
      </Sheet>}
    </div>
  );
}

const anchorId = (path: string) => "pf-" + fingerprint(path);
