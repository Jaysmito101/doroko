import { Fragment } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { ContinuousProposal, ContinuousTaskSummary, PatchReviewComment, ProposalActivity, ReviewAttachment } from "../shared/continuous.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { Lightbox } from "./chat/image.tsx";
import { prepareImage, uploadImage } from "./chat/images.ts";
import { Markdown } from "./chat/Markdown.tsx";
import { tokenize } from "./code.tsx";
import { Icon } from "./icons.tsx";
import { useFlag, usePageTitle, useWrap } from "./prefs.ts";
import { go, href } from "./router.ts";
import { embedAttachments, splitDiff, unifiedRows, withoutTitleHeading, type SplitFile } from "./patchmodel.ts";
import { Badge, Button, Disclosure, Empty, ErrorBox, Field, Notice, Sheet, Spinner } from "./ui.tsx";

const stateTone = (state: string) => state === "running" || state === "pending" || state === "working" || state === "reworking" ? "accent" : state === "approved" ? "ok" : state === "rejected" ? "neutral" : "warn";
const stateLabel = (state: string) => ({ pending: "Ready for review", working: "Working", reworking: "Reworking", approved: "Approved", rejected: "Rejected", "over-limit": "Over the size limit", error: "Needs attention" } as Record<string, string>)[state] ?? state;

// ---------------------------------------------------------------- attachments (the agent's images and notes)
type Loaded = { mime: string; size: number; data: string };
const cache = new Map<string, Promise<Loaded>>();
const keyOf = (taskId: string, proposalId: string, revision: number, id: string) => `${taskId}/${proposalId}/${revision}/${id}`;
function fetchAttachment(devId: string, taskId: string, proposalId: string, revision: number, id: string): Promise<Loaded> {
  const key = keyOf(taskId, proposalId, revision, id);
  let p = cache.get(key);
  if (!p) {
    p = rpc<Loaded>(devId, "continuous.attachment", { task: taskId, proposal: proposalId, revision, attachment: id });
    cache.set(key, p);
    p.catch(() => cache.delete(key)); // a failure may be temporary: ask again next time
    if (cache.size > 24) cache.delete(cache.keys().next().value!);
  }
  return p;
}
function useAttachment(ctx: AttachCtx, att: ReviewAttachment, enabled = true) {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    setError("");
    fetchAttachment(ctx.devId, ctx.taskId, ctx.proposalId, ctx.revision, att.id).then((d) => { if (alive) setData(d); }, (e) => { if (alive) setError((e as Error).message); });
    return () => { alive = false; };
  }, [ctx.devId, ctx.taskId, ctx.proposalId, ctx.revision, att.id, enabled]);
  return { data, error };
}
type AttachCtx = { devId: string; taskId: string; proposalId: string; revision: number };

/** An image the agent attached, shown as a figure: loads by itself, tap to enlarge. */
function Figure({ ctx, att, caption, quiet }: { ctx: AttachCtx; att: ReviewAttachment; caption?: string; quiet?: boolean }) {
  const { data, error } = useAttachment(ctx, att);
  const [big, setBig] = useState(false);
  const src = data ? `data:${data.mime};base64,${data.data}` : "";
  return (
    <figure class="pr-figure">
      {error ? <div class="pr-figure-empty faint small">{att.name}: {error}</div>
        : !data ? <div class="pr-figure-empty"><Spinner /></div>
        : <button type="button" class="pr-figure-btn" onClick={() => setBig(true)} aria-label={`Enlarge ${caption || att.name}`}><img src={src} alt={caption || att.name} loading="lazy" /></button>}
      <figcaption>{caption || att.name}{!quiet && <span class="faint xs"> · {att.source === "reviewer" ? "your screenshot · " : ""}{(att.size / 1024).toFixed(1)} KiB</span>}</figcaption>
      {big && <Lightbox src={src} alt={caption || att.name} onClose={() => setBig(false)} />}
    </figure>
  );
}

/** The text of an attached file; only mounted (so only fetched) once the person opens it. */
function TextBody({ ctx, att }: { ctx: AttachCtx; att: ReviewAttachment }) {
  const { data, error } = useAttachment(ctx, att);
  const text = useMemo(() => (data ? new TextDecoder().decode(Uint8Array.from(atob(data.data), (c) => c.charCodeAt(0))) : ""), [data]);
  return error ? <p class="faint small">{error}</p> : !data ? <Spinner /> : <pre class="pr-text">{text}</pre>;
}
/** A text file the agent attached (CLI output, notes). */
function TextAttachment({ ctx, att }: { ctx: AttachCtx; att: ReviewAttachment }) {
  return <Disclosure title={att.name} icon="file" meta={<span class="small">{(att.size / 1024).toFixed(1)} KiB</span>}><TextBody ctx={ctx} att={att} /></Disclosure>;
}

// ---------------------------------------------------------------- the diff
function Code({ text }: { text: string }) {
  if (text.length > 600) return <>{text}</>; // a minified line is not worth colouring
  return <>{tokenize(text).map((t, i) => (t.t ? <span class={"tk-" + t.t} key={i}>{t.v}</span> : t.v))}</>;
}

type Anchor = { line: number; side: "before" | "after" };
function PatchDiff({ file, comments, canComment, onAdd, layout, wrap }: {
  file: SplitFile; comments: PatchReviewComment[]; canComment: boolean; onAdd: (file: string, line: number, side: "before" | "after", text: string) => Promise<void>; layout: "unified" | "split"; wrap: boolean;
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
    <button type="button" class="pr-ln" disabled={!canComment} aria-label={`Comment on ${file.path} line ${line}, ${side === "before" ? "before" : "after"} the change`} title={canComment ? "Add a comment on this line" : "This patch is not taking comments"}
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

  if (layout === "split") return (
    <div class="pr-diff-scroll"><table class={"pr-diff split" + (wrap ? " wrap" : "")} aria-label={`${file.path}, before and after`}>
      <colgroup><col class="n" /><col /><col class="n" /><col /></colgroup>
      <thead><tr><th colSpan={2}>Before</th><th colSpan={2}>After</th></tr></thead>
      <tbody>{file.rows.map((r, i) => r.kind === "hunk" ? <tr class="pr-hunk" key={i}><td colSpan={4}>{r.hunk}</td></tr> : (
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
      <tbody>{unifiedRows(file.rows).map((r, i) => r.kind === "hunk" ? <tr class="pr-hunk" key={i}><td colSpan={2}>{r.text}</td></tr> : (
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

function FileList({ files, active, onPick, comments }: { files: SplitFile[]; active: string; onPick: (path: string) => void; comments: PatchReviewComment[] }) {
  return (
    <ul class="pr-filelist">
      {files.map((f) => {
        const slash = f.path.lastIndexOf("/"), n = comments.filter((c) => c.file === f.path).length;
        return (
          <li key={f.path}>
            <button type="button" class={"pr-file" + (f.path === active ? " on" : "")} aria-current={f.path === active ? "true" : undefined} onClick={() => onPick(f.path)} title={f.path}>
              <span class="pr-file-name"><b>{f.path.slice(slash + 1)}</b>{slash > 0 && <span class="faint xs">{f.path.slice(0, slash)}</span>}</span>
              <span class="pr-counts">{n > 0 && <span class="pr-ncom" title={`${n} comment${n === 1 ? "" : "s"}`}><Icon name="message" size={12} />{n}</span>}<span class="add">+{f.added}</span><span class="del">−{f.removed}</span></span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- the activity log
export function RunHistory({ activity }: { activity: ProposalActivity[] }) {
  if (!activity.length) return <Empty icon="terminal" title="No activity yet">What the agent does will appear here as it works.</Empty>;
  const attempts = [...new Set(activity.map((item) => item.revision))].sort((a, b) => a - b);
  const latest = attempts.at(-1);
  return <div class="agent-run-history">
    <div class="agent-run-sessions">{[...attempts].reverse().map((attempt) => {
      const events = activity.filter((item) => item.revision === attempt);
      const startedAt = events[0]?.at;
      return <Disclosure key={attempt} icon="terminal" title={`Session ${attempt}`} meta={<span class="small">{events.length} events{startedAt ? ` · ${new Date(startedAt).toLocaleTimeString()}` : ""}</span>} defaultOpen={attempt === latest}>
        <ol class="agent-run-timeline">{events.map((item) => {
          const label = item.kind === "message" ? "Message" : item.kind === "tool" ? `Tool${item.status ? ` · ${item.status}` : ""}` : item.kind === "session" ? "Session" : item.kind === "step" ? `Step${item.status ? ` · ${item.status}` : ""}` : "Error";
          const tone = item.kind === "error" || item.status === "error" ? "danger" : item.kind === "session" || item.status === "running" ? "accent" : item.status === "ok" ? "ok" : "neutral";
          return <li class="agent-run-event" key={item.id}>
            <div class="agent-run-event-head"><span class="agent-run-event-title"><Badge tone={tone}>{label}</Badge><b>{item.stepIndex !== undefined ? `Step ${item.stepIndex} · ` : ""}{item.title}</b></span><time class="faint xs" dateTime={new Date(item.at).toISOString()}>{new Date(item.at).toLocaleTimeString()}</time></div>
            {item.sessionId && <div class="agent-run-session-id"><span class="faint xs">Provider session</span><code class="mono">{item.sessionId}</code></div>}
            {item.text && item.kind !== "session" && (item.kind === "tool" ? <details class="agent-run-payload"><summary>Input</summary><pre>{item.text}</pre></details> : <p class="agent-run-event-message">{item.text}</p>)}
            {item.output && <details class="agent-run-payload"><summary>Output</summary><pre>{item.output}</pre></details>}
          </li>;
        })}</ol>
      </Disclosure>;
    })}</div>
  </div>;
}

// ---------------------------------------------------------------- the review form (a side column on desktop, a sheet on phones)
type FormProps = {
  task: ContinuousTaskSummary; proposal: ContinuousProposal; revisionLimit: boolean; hasDiff: boolean; reviewable: boolean; busy: boolean; uploading: boolean;
  comment: string; setComment: (v: string) => void; branch: string; setBranch: (v: string) => void; commentCount: number; attachCount: number;
  onAction: (a: "approve" | "rework" | "reject" | "delete") => void; onAttach: (input: HTMLInputElement) => void; canAttach: boolean;
};
function ReviewForm(p: FormProps) {
  const canRework = p.reviewable && (!!p.comment.trim() || p.commentCount > 0);
  return (
    <div class="pr-form">
      {p.proposal.state === "pending" && <section class="pr-form-block">
        <h3>Approve</h3>
        <Field label="Branch name" hint={`Created on this device from ${p.task.baseBranch}. Nothing is pushed.`}>
          <input value={p.branch} maxLength={180} onInput={(e) => p.setBranch((e.currentTarget as HTMLInputElement).value)} autocapitalize="none" autocorrect="off" spellcheck={false} />
        </Field>
        <Button block primary disabled={p.busy || p.uploading || !p.revisionLimit || !p.hasDiff || !p.branch.trim()} onClick={() => p.onAction("approve")}>Approve and create branch</Button>
      </section>}
      {p.reviewable && <section class="pr-form-block">
        <h3>Request changes</h3>
        <Field label="What should the agent change?" hint={p.commentCount ? `Plus ${p.commentCount} comment${p.commentCount === 1 ? "" : "s"} on lines.` : "Write a note, or tap a line number in Changes to comment on a line."}>
          <textarea rows={4} maxLength={4000} value={p.comment} onInput={(e) => p.setComment((e.currentTarget as HTMLTextAreaElement).value)} placeholder="e.g. Keep the old behaviour when the list is empty." />
        </Field>
        {p.canAttach && <label class="btn btn-sm pr-attach">
          <Icon name="image" size={14} />{p.uploading ? "Uploading…" : p.attachCount ? `Add a screenshot (${p.attachCount} attached)` : "Add a screenshot"}
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple disabled={p.uploading || p.attachCount >= 6} onChange={(e) => p.onAttach(e.currentTarget as HTMLInputElement)} />
        </label>}
        <Button block disabled={p.busy || p.uploading || !canRework} onClick={() => p.onAction("rework")}>{p.busy ? "Sending…" : "Send for rework"}</Button>
        <Button block ghost danger disabled={p.busy || p.uploading} onClick={() => p.onAction("reject")}>Reject patch</Button>
      </section>}
      {p.proposal.branch && <Notice tone="ok">Approved on the local branch <span class="mono">{p.proposal.branch}</span>.</Notice>}
      {p.proposal.state === "reworking" && <Notice>Rework is queued ahead of new patches and starts when the agent is free.</Notice>}
      {p.proposal.state === "working" && <Notice>The agent is still working on this patch.</Notice>}
      {p.proposal.state === "rejected" && <Button block danger disabled={p.busy} onClick={() => p.onAction("delete")}>Delete rejected patch</Button>}
    </div>
  );
}

// ---------------------------------------------------------------- the page
type PatchDetail = { task: ContinuousTaskSummary; proposal: ContinuousProposal };
type Tab = "overview" | "changes" | "activity";

export function ContinuousPatchPage({ devId, wsId, base, route, taskId, proposalId }: { devId: string; wsId: string; base: string[]; route: { q: URLSearchParams }; taskId: string; proposalId: string }) {
  const valid = /^[0-9a-f]{16}$/.test(taskId) && /^[0-9a-f]{16}$/.test(proposalId);
  const detail = useLoad<PatchDetail>(() => valid ? rpc(devId, "continuous.patch", { task: taskId, proposal: proposalId }) : Promise.reject(new Error("This patch link is invalid")),
    [devId, taskId, proposalId], 5000, (event) => event.t === "changed" && event.dev === devId && event.ws === wsId && event.ev === "continuous");
  const here = [...base, "patch", taskId, proposalId];
  const tab = (["overview", "changes", "activity"].includes(route.q.get("v") ?? "") ? route.q.get("v") : "overview") as Tab;
  const selectedFile = route.q.get("file") ?? "";
  const [split, setSplit] = useFlag("patchSplit", false);
  const [wrap, setWrap] = useWrap();
  const [branch, setBranch] = useState("");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const proposal = detail.data?.proposal, task = detail.data?.task;
  const revision = proposal?.revisions.at(-1);
  usePageTitle(proposal?.title, "Patch");

  const files = useMemo(() => (revision ? splitDiff(revision.diff, revision.files) : []), [revision?.diff, revision?.revision]);
  const activeFile = files.find((f) => f.path === selectedFile) ?? files[0];
  const activeIndex = activeFile ? files.indexOf(activeFile) : -1;
  const comments = revision?.reviewComments ?? [];
  const attachments = revision?.attachments ?? [];
  const reviewable = !!proposal && ["pending", "over-limit", "error"].includes(proposal.state);
  const ctx: AttachCtx | null = task && proposal && revision ? { devId, taskId: task.id, proposalId: proposal.id, revision: revision.revision } : null;
  const doc = useMemo(() => {
    if (!revision || !proposal) return null;
    const placeholder = revision.explanation.startsWith("This saved patch predates attached explanation documents.");
    const { text, used } = embedAttachments(withoutTitleHeading(revision.explanation, proposal.title), attachments);
    return { text, used, placeholder };
  }, [revision?.explanation, revision?.revision, proposal?.title, attachments.length]);

  useEffect(() => {
    if (!proposal) return;
    const slug = proposal.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "change";
    setBranch(`agent/${slug}`);
    setComment(proposal.comment ?? "");
  }, [proposalId, proposal?.title]);

  const open = (v: Tab, file?: string) => go(here, { v: v === "overview" ? undefined : v, ...(file ? { file } : {}) });

  const action = async (name: "approve" | "rework" | "reject" | "delete") => {
    if (!proposal || !task) return;
    setBusy(true);
    try {
      if (name === "approve") { await rpc(devId, "continuous.approve", { task: task.id, proposal: proposal.id, branch }); toast(`Created local branch ${branch}`); }
      else if (name === "rework") { await rpc(devId, "continuous.rework", { task: task.id, proposal: proposal.id, comment: comment.trim() }); toast("Patch sent back for rework"); }
      else if (name === "reject") { await rpc(devId, "continuous.reject", { task: task.id, proposal: proposal.id }); toast("Patch marked as rejected"); }
      else { await rpc(devId, "continuous.proposal.delete", { task: task.id, proposal: proposal.id }); toast("Rejected patch deleted"); go(base); return; }
      setSheet(false);
      await detail.reload();
    } catch (error) { toast((error as Error).message, true); }
    finally { setBusy(false); }
  };
  const addInlineComment = async (file: string, line: number, side: "before" | "after", text: string) => {
    if (!task || !proposal || !revision) return;
    try { await rpc(devId, "continuous.review.comment", { task: task.id, proposal: proposal.id, revision: revision.revision, file, line, side, text }); toast("Comment added"); await detail.reload(); }
    catch (error) { toast((error as Error).message, true); throw error; }
  };
  const attachScreenshots = async (input: HTMLInputElement) => {
    const picked = Array.from(input.files ?? []);
    input.value = "";
    if (!task || !proposal || !revision || !picked.length) return;
    if (attachments.length + picked.length > 6) { toast("A patch revision can have up to 6 attachments", true); return; }
    setUploading(true);
    try {
      const prepared: Awaited<ReturnType<typeof prepareImage>>[] = [];
      let total = attachments.reduce((sum, a) => sum + a.size, 0);
      for (const file of picked) {
        const p = await prepareImage(file);
        total += p.blob.size;
        if (total > 3 * 1024 * 1024) throw new Error("Attachments for a patch revision are limited to 3 MiB in total");
        prepared.push(p);
      }
      for (const p of prepared) {
        const upload = await uploadImage(devId, p.blob);
        await rpc(devId, "continuous.review.attach", { task: task.id, proposal: proposal.id, revision: revision.revision, upload, name: p.name });
      }
      toast(`${picked.length} screenshot${picked.length === 1 ? "" : "s"} attached; they go to the agent with your rework request`);
      await detail.reload();
    } catch (error) { toast((error as Error).message, true); }
    finally { setUploading(false); }
  };

  if (detail.loading && !detail.data) return <div class="pr"><div class="pr-center"><Spinner /></div></div>;
  if (detail.error || !task || !proposal) return (
    <div class="pr"><div class="pr-body"><a class="pr-back" href={href(base)}><Icon name="chevron-left" size={16} />All patches</a><ErrorBox msg={detail.error || "Patch not found"} retry={() => void detail.reload()} /></div></div>
  );

  const added = files.reduce((n, f) => n + f.added, 0), removed = files.reduce((n, f) => n + f.removed, 0);
  const formProps: FormProps = {
    task, proposal, revisionLimit: revision?.withinLimit ?? true, hasDiff: !!revision?.diff, reviewable, busy, uploading, comment, setComment, branch, setBranch,
    commentCount: comments.length, attachCount: attachments.filter((a) => a.source === "reviewer").length, onAction: (a) => void action(a), onAttach: (i) => void attachScreenshots(i), canAttach: task.agent !== "antigravity",
  };
  const loose = revision && doc ? attachments.filter((a) => a.kind === "image" && !doc.used.has(a.id)) : [];
  const notes = revision ? attachments.filter((a) => a.kind === "text") : [];

  return (
    <div class="pr">
      <header class="pr-head">
        <a class="pr-back" href={href(base)}><Icon name="chevron-left" size={16} />All patches</a>
        <h1 class="pr-title">{proposal.title}</h1>
        <div class="pr-meta">
          <Badge tone={stateTone(proposal.state)}>{stateLabel(proposal.state)}</Badge>
          {revision && <><span class="pr-chip"><span class="add">+{added}</span> <span class="del">−{removed}</span></span><span class="pr-chip">{revision.files.length} file{revision.files.length === 1 ? "" : "s"}</span><span class="pr-chip" title="Changed code lines against the limit for this run">{revision.codeLines} / {task.maxCodeLines} lines</span></>}
          <span class="pr-chip faint">#{proposal.iteration} · base <code>{proposal.baseCommit.slice(0, 8)}</code></span>
          <button type="button" class="btn btn-sm btn-ghost pr-refresh" onClick={() => void detail.reload()} aria-label="Refresh"><Icon name="refresh" size={14} /></button>
        </div>
        {(proposal.promptTitle || task.promptPreview) && <p class="pr-from"><span class="faint">From the prompt</span> {proposal.promptTitle || task.promptPreview}</p>}
      </header>

      <nav class="pr-tabs" aria-label="Patch sections">
        {([["overview", "Overview"], ["changes", `Changes${files.length ? ` · ${files.length}` : ""}`], ["activity", "Activity"]] as [Tab, string][]).map(([id, label]) => (
          <a key={id} href={href(here, { v: id === "overview" ? undefined : id, ...(id === "changes" && selectedFile ? { file: selectedFile } : {}) })} aria-current={tab === id ? "page" : undefined}>{label}{id === "changes" && comments.length > 0 && <span class="pr-dot" title={`${comments.length} comments`} />}</a>
        ))}
      </nav>

      <div class="pr-body">
        {proposal.currentWork && <Notice tone="accent">{proposal.state === "reworking" ? "Reworking: " : "Working: "}{proposal.currentWork}</Notice>}
        {task.state === "waiting-quota" && <Notice tone="warn">The provider asked the CLI to retry. Doroko will check again {task.nextCheckAt ? `at ${new Date(task.nextCheckAt).toLocaleString()}` : "soon"} and carry on by itself.</Notice>}
        {proposal.error && <Notice tone="warn">{proposal.error}</Notice>}
        {revision && !revision.withinLimit && <Notice tone="danger">This patch changes more than the {task.maxCodeLines} code lines allowed for this run. Send it back for rework to make it smaller.</Notice>}

        <div class="pr-grid">
          <main class="pr-main">
            {!revision && <div class="pr-card"><b>The agent is preparing this patch.</b><p class="faint small">The explanation, the changes and any images show up here as soon as the first version is ready.</p></div>}

            {revision && tab === "overview" && <>
              <article class="pr-card pr-doc" aria-label="What this patch does">
                <div class="pr-card-head"><h2>What this patch does</h2>{doc?.placeholder && <Badge>No explanation saved</Badge>}</div>
                <div class="doc">
                  {doc?.placeholder ? <p class="faint">This patch was saved before explanation documents existed.</p>
                    : <Markdown text={doc?.text ?? ""} img={(path, alt) => {
                      const id = /^attachment\/([0-9a-f]{16})$/.exec(path)?.[1];
                      const att = id ? attachments.find((a) => a.id === id) : undefined;
                      return att && ctx ? <Figure ctx={ctx} att={att} caption={alt} quiet /> : <span class="faint">[image: {alt || path}]</span>;
                    }} />}
                </div>
              </article>

              {ctx && loose.length > 0 && <section class="pr-card" aria-label="More images">
                <div class="pr-card-head"><h2>More images</h2><span class="faint xs">{loose.length}</span></div>
                <div class="pr-figures">{loose.map((a) => <Figure key={a.id} ctx={ctx} att={a} />)}</div>
              </section>}
              {ctx && notes.length > 0 && <section class="pr-card" aria-label="Notes and output">
                <div class="pr-card-head"><h2>Notes and CLI output</h2><span class="faint xs">{notes.length}</span></div>
                {notes.map((a) => <TextAttachment key={a.id} ctx={ctx} att={a} />)}
              </section>}
              {files.length > 0 && <button type="button" class="pr-jump" onClick={() => open("changes")}>Review the changes <span class="faint">{files.length} file{files.length === 1 ? "" : "s"}, +{added} −{removed}</span><Icon name="chevron-right" size={16} /></button>}
            </>}

            {revision && tab === "changes" && (files.length && activeFile ? (
              <div class="pr-changes">
                <aside class="pr-files-col" aria-label="Changed files"><FileList files={files} active={activeFile.path} comments={comments} onPick={(p) => open("changes", p)} /></aside>
                <div class="pr-diffcol">
                  <div class="pr-filebar">
                    <button type="button" class="pr-filepick" onClick={() => setFilesOpen(true)} aria-label="Choose a file"><span class="pr-filepick-path mono">{activeFile.path}</span><span class="faint xs">{activeIndex + 1} of {files.length}</span><Icon name="chevron-down" size={16} /></button>
                    <div class="pr-filetools">
                      <Button sm ghost aria-label="Previous file" disabled={activeIndex <= 0} onClick={() => open("changes", files[activeIndex - 1]!.path)}><Icon name="chevron-left" size={16} /></Button>
                      <Button sm ghost aria-label="Next file" disabled={activeIndex >= files.length - 1} onClick={() => open("changes", files[activeIndex + 1]!.path)}><Icon name="chevron-right" size={16} /></Button>
                      <Button sm ghost aria-pressed={wrap} class={wrap ? "btn-on" : ""} onClick={() => setWrap(!wrap)}>Wrap</Button>
                      <Button sm class="desk-only" onClick={() => setSplit(!split)}>{split ? "Unified" : "Split"}</Button>
                    </div>
                  </div>
                  <PatchDiff key={activeFile.path + (split ? "s" : "u")} file={activeFile} comments={comments.filter((c) => c.file === activeFile.path)} canComment={reviewable} onAdd={addInlineComment} layout={split && typeof matchMedia === "function" && matchMedia("(min-width: 900px)").matches ? "split" : "unified"} wrap={wrap} />
                  {activeIndex < files.length - 1 && <button type="button" class="pr-jump" onClick={() => open("changes", files[activeIndex + 1]!.path)}>Next file <span class="faint mono">{files[activeIndex + 1]!.path.split("/").pop()}</span><Icon name="chevron-right" size={16} /></button>}
                </div>
              </div>
            ) : <Empty icon="file" title="No text changes">{revision.files.length ? "These files changed but have no text diff to show." : "The agent proposed no file changes."}</Empty>)}

            {tab === "activity" && <RunHistory activity={proposal.activity} />}
          </main>

          <aside class="pr-side" aria-label="Review">
            <div class="pr-card"><div class="pr-card-head"><h2>Review</h2><Badge tone={stateTone(proposal.state)}>{stateLabel(proposal.state)}</Badge></div><ReviewForm {...formProps} /></div>
          </aside>
        </div>
      </div>

      <div class="pr-bar">
        {reviewable
          ? <Button primary block onClick={() => setSheet(true)}>Review this patch{comments.length ? ` · ${comments.length} comment${comments.length === 1 ? "" : "s"}` : ""}</Button>
          : <div class="pr-bar-status"><Badge tone={stateTone(proposal.state)}>{stateLabel(proposal.state)}</Badge>{proposal.state === "rejected" ? <Button sm danger disabled={busy} onClick={() => void action("delete")}>Delete</Button> : proposal.branch ? <span class="mono small truncate">{proposal.branch}</span> : null}</div>}
      </div>

      {sheet && <Sheet title="Review this patch" onClose={() => setSheet(false)}><ReviewForm {...formProps} /></Sheet>}
      {filesOpen && <Sheet title={`Changed files · ${files.length}`} onClose={() => setFilesOpen(false)}><FileList files={files} active={activeFile?.path ?? ""} comments={comments} onPick={(p) => { setFilesOpen(false); open("changes", p); }} /></Sheet>}
    </div>
  );
}
