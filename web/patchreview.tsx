import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { ContinuousProposal, ContinuousTaskSummary, PatchRevision, ProposalActivity, ReviewAttachment } from "../shared/continuous.ts";
import { buildReport, pullRequestBody, reportOutline, reportZip, slug, type LoadedAttachment, type OutlineItem } from "./patchexport.ts";
import { api, rpc, toast, useLoad } from "./api.ts";
import { Lightbox } from "./chat/image.tsx";
import { prepareImage, uploadImage } from "./chat/images.ts";
import { Markdown } from "./chat/Markdown.tsx";
import { Icon } from "./icons.tsx";
import { useFlag, useFocusView, usePageTitle, useWrap } from "./prefs.ts";
import { go, href } from "./router.ts";
import { diffSections, embedAttachments, splitDiff, withoutTitleHeading } from "./patchmodel.ts";
import { FileList, PatchChanges } from "./patchchanges.tsx";
import { Badge, Button, Disclosure, Empty, ErrorBox, Field, Notice, Select, Sheet, Spinner } from "./ui.tsx";

type EditFileScreenComponent = typeof import("./patchedit.tsx").EditFileScreen;

/** A section of the report that folds away; whether it is open is remembered in this browser. */
function Fold({ id, title, meta, children, defaultOpen = true, label }: { id: string; title: string; meta?: ComponentChildren; children: ComponentChildren; defaultOpen?: boolean; label?: string }) {
  const [open, setOpen] = useFlag(`prFold:${id}`, defaultOpen);
  return (
    <section class={"pr-card pr-fold" + (open ? " open" : "")} aria-label={label ?? title}>
      <button type="button" class="pr-fold-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <h2>{title}</h2><span class="pr-fold-meta">{meta}<Icon name="chevron-down" size={16} class="pr-chev" /></span>
      </button>
      {open && <div class="pr-fold-body">{children}</div>}
    </section>
  );
}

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
  comment: string; setComment: (v: string) => void; branch: string; setBranch: (v: string) => void; pushAfterApproval: boolean; setPushAfterApproval: (v: boolean) => void;
  createPullRequest: boolean; setCreatePullRequest: (v: boolean) => void; githubLinked: boolean; githubRepository: string; githubBranches: string[]; githubBranchesError: string; githubBranchesLoading: boolean; prBase: string; setPrBase: (v: string) => void; prTitle: string; setPrTitle: (v: string) => void;
  githubRemotes: { name: string; githubRepo: string | null }[]; gitRemotesError: string; gitRemotesLoading: boolean; pushRemote: string; setPushRemote: (v: string) => void;
  commentCount: number; attachCount: number; prPrefs: ReportPrefs; outline: OutlineItem[]; imageCount: number;
  onAction: (a: "approve" | "publish" | "rework" | "reject" | "delete") => void; onAttach: (input: HTMLInputElement) => void; canAttach: boolean; onOpenGithub: () => void;
};
function ReviewForm(p: FormProps) {
  const canRework = p.reviewable && (!!p.comment.trim() || p.commentCount > 0);
  const prRemotes = p.githubRemotes.filter((item) => item.githubRepo?.toLowerCase() === p.githubRepository.toLowerCase());
  const matchingRemote = prRemotes.some((item) => item.name === p.pushRemote);
  return (
    <div class="pr-form">
      {p.proposal.state === "pending" && <section class="pr-form-block">
        <h3>Approve</h3>
        <Field label="Branch name" hint={`Created on this device from ${p.task.baseBranch}.`}>
          <input value={p.branch} maxLength={180} onInput={(e) => p.setBranch((e.currentTarget as HTMLInputElement).value)} autocapitalize="none" autocorrect="off" spellcheck={false} />
        </Field>
        <label class="pr-push-option"><input type="checkbox" checked={p.pushAfterApproval} onChange={(e) => p.setPushAfterApproval((e.currentTarget as HTMLInputElement).checked)} disabled={p.busy || p.uploading || p.createPullRequest} /><span><b>Push to remote after approval</b><small>{p.createPullRequest ? "Required to open the pull request." : "Publishes the new branch after it is created. Uses origin, or the only configured remote."}</small></span></label>
        <label class="pr-push-option"><input type="checkbox" checked={p.createPullRequest} onChange={(e) => p.setCreatePullRequest((e.currentTarget as HTMLInputElement).checked)} disabled={p.busy || p.uploading || !p.githubLinked} /><span><b>Create GitHub pull request after approval</b><small>{p.githubLinked ? "Approves the patch, pushes its branch, then opens a PR." : "Link a GitHub account and repository in Git → Pull requests first."}</small></span></label>
        {p.createPullRequest && <Field label="Pull request base branch" id="pr-base-branch" hint={p.githubBranchesError || "The patch branch will be compared against this GitHub branch."}>
          <Select id="pr-base-branch" value={p.prBase} onChange={p.setPrBase} empty={p.githubBranchesError ? "Could not load branches" : "Loading branches…"} searchPlaceholder="Find a branch…"
            options={p.githubBranches.filter((name) => name !== p.branch).map((name) => ({ value: name, label: name }))} />
        </Field>}
        {p.createPullRequest && <Field label="Push branch to" id="pr-push-remote" hint={p.gitRemotesError || (prRemotes.length ? `Pushes to ${p.githubRepository}.` : `No Git remote points to ${p.githubRepository}; add that remote on the device first.`)}>
          <Select id="pr-push-remote" value={p.pushRemote} onChange={p.setPushRemote} disabled={p.gitRemotesLoading || !!p.gitRemotesError}
            empty={p.gitRemotesLoading ? "Loading remotes…" : p.gitRemotesError ? "Could not load remotes" : p.githubRemotes.length ? "No matching GitHub remote" : "No Git remotes configured"}
            options={prRemotes.map((item) => ({ value: item.name, label: item.name, hint: item.githubRepo ?? undefined }))} />
        </Field>}
        {p.createPullRequest && <Field label="Pull request title" id="patch-pr-title"><input id="patch-pr-title" maxLength={256} value={p.prTitle} onInput={(e) => p.setPrTitle((e.currentTarget as HTMLInputElement).value)} /></Field>}
        {p.createPullRequest && <div class="pr-prbody">
          <div class="pr-prbody-head"><b>Description</b><small class="faint">The report, as in Export</small></div>
          <ReportOptionsPanel prefs={p.prPrefs} imageCount={p.imageCount} outline={p.outline} />
        </div>}
        <Button block primary disabled={p.busy || p.uploading || !p.revisionLimit || !p.hasDiff || !p.branch.trim() || p.createPullRequest && (!p.githubLinked || p.githubBranchesLoading || !!p.githubBranchesError || !p.prBase || !p.prTitle.trim() || p.gitRemotesLoading || !!p.gitRemotesError || !matchingRemote)} onClick={() => p.onAction("approve")}>{p.createPullRequest ? "Approve, push & create PR" : p.pushAfterApproval ? "Approve and push branch" : "Approve and create branch"}</Button>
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
      {p.proposal.branch && <>
        {p.proposal.publishedAt
          ? <><Notice tone="ok">Approved and pushed to <b>{p.proposal.publishedRemote || "remote"}</b>: <span class="mono">{p.proposal.branch}</span> · {new Date(p.proposal.publishedAt).toLocaleString()}</Notice><Button block onClick={p.onOpenGithub}>Open pull requests</Button></>
          : <section class="pr-form-block"><h3>Publish branch</h3><p class="faint small">The approved branch is local. Choose the remote that hosts it; Git will reject any non-fast-forward update.</p>
            {p.gitRemotesLoading && <Spinner />}{!p.gitRemotesLoading && !p.githubRemotes.length && <Notice tone="warn">No Git remote is configured. Add one on the device before publishing this branch.</Notice>}
            {p.githubRemotes.length > 0 && <Field label="Remote" id="pr-publish-remote" hint={p.gitRemotesError || "Remote URLs are kept private; GitHub repositories are identified by owner/repo."}><Select id="pr-publish-remote" value={p.pushRemote} onChange={p.setPushRemote} options={p.githubRemotes.map((item) => ({ value: item.name, label: item.name, hint: item.githubRepo ?? "non-GitHub" }))} /></Field>}
            <Button block disabled={p.busy || p.gitRemotesLoading || !!p.gitRemotesError || !p.githubRemotes.length || !p.pushRemote} onClick={() => p.onAction("publish")}>Push branch</Button></section>}
      </>}
      {p.proposal.state === "reworking" && <Notice>Rework is queued ahead of new patches and starts when the agent is free.</Notice>}
      {p.proposal.state === "working" && <Notice>The agent is still working on this patch.</Notice>}
      {p.proposal.state === "rejected" && <Button block danger disabled={p.busy} onClick={() => p.onAction("delete")}>Delete rejected patch</Button>}
    </div>
  );
}

// ---------------------------------------------------------------- export and share
function saveFile(name: string, data: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement("a");
  a.href = url; a.download = name; a.rel = "noopener";
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
/**
 * Copies content that is still being prepared (the images load from the device first). The clipboard item is created during the tap,
 * with the content as a promise, which is what Safari needs; where that is not supported it falls back to plain text once ready.
 */
async function copyLater(types: string[], produce: Promise<Record<string, string>>) {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem(Object.fromEntries(types.map((t) => [t, produce.then((v) => new Blob([v[t] ?? ""], { type: t }))])))]);
      return;
    } catch { /* an older browser: try plain text below */ }
  }
  await navigator.clipboard.writeText((await produce)["text/plain"] ?? "");
}

// ---------------------------------------------------------------- report content: one source for Export and for pull requests
type ImageChoice = "link" | "embed" | "none";
/**
 * What goes into a report, remembered in this browser. Export and pull requests keep separate settings (a PR cannot embed images, and
 * GitHub already shows the diff), but they share the link lifetime.
 */
function useReportPrefs(scope: "export" | "pr") {
  const pre = scope === "export" ? "export" : "prBody";
  const [includeDiff, setIncludeDiff] = useFlag(`${pre}Diff`, scope === "export");
  const [includeNotes, setIncludeNotes] = useFlag(`${pre}Notes`, true);
  const [trackViews, setTrackViews] = useFlag(`${pre}TrackViews`, true);
  const [embedFlag, setEmbedFlag] = useFlag("exportEmbed", false);   // export: public links unless you choose to embed
  const [prImages, setPrImages] = useFlag("prBodyImages", true);     // pull request: public links, or left out
  const images: ImageChoice = scope === "export" ? (embedFlag ? "embed" : "link") : (prImages ? "link" : "none");
  const setImages = (v: ImageChoice) => { if (scope === "export") setEmbedFlag(v === "embed"); else setPrImages(v === "link"); };
  const [days, setDaysState] = useState(() => { try { return Number(localStorage.getItem("doroko:shareDays")) || 30; } catch { return 30; } });
  const setDays = (v: number) => { setDaysState(v); try { localStorage.setItem("doroko:shareDays", String(v)); } catch { /* not remembered */ } };
  // Other left-out sections are for this report only: explanation headings differ from patch to patch.
  const [omit, setOmit] = useState<string[]>([]);
  const keeps = (id: string) => id === "diff" ? includeDiff : id === "notes" ? includeNotes : !omit.includes(id);
  const keep = (id: string, on: boolean) => {
    if (id === "diff") setIncludeDiff(on);
    else if (id === "notes") setIncludeNotes(on);
    else setOmit((cur) => on ? cur.filter((x) => x !== id) : cur.includes(id) ? cur : [...cur, id]);
  };
  return { scope, includeDiff, setIncludeDiff, includeNotes, setIncludeNotes, trackViews, setTrackViews, images, setImages, days, setDays, omit, setOmit, keeps, keep };
}
type ReportPrefs = ReturnType<typeof useReportPrefs>;
type ReportSource = { devId: string; task: ContinuousTaskSummary; proposal: ContinuousProposal; revision: PatchRevision };

/** Talks to the device and the share service for one report: attachment bytes, public image links and the view counter. */
function reportParts({ devId, task, proposal, revision }: ReportSource, days: number) {
  const imageAtts = revision.attachments.filter((a) => a.kind === "image");
  const owner = { dev: devId, workspace: task.ws, task: task.id, proposal: proposal.id, revision: revision.revision, label: proposal.title.slice(0, 160), baseBranch: task.baseBranch, branch: proposal.branch ?? "", days };
  return {
    /** Text notes always; image bytes only when they go into the report itself. */
    load: (withImages: boolean) => Promise.all(revision.attachments.map(async (att): Promise<LoadedAttachment> => {
      if (att.kind === "image" && !withImages) return { att, mime: att.mime, base64: "" };
      const d = await fetchAttachment(devId, task.id, proposal.id, revision.revision, att.id);
      return { att, mime: d.mime, base64: d.data };
    })),
    /** One public link per image (the server keeps a copy and reuses the link for the same image). */
    links: async () => {
      const out = new Map<string, string>();
      for (const att of imageAtts) {
        // the browser reads the image from the device over its encrypted channel and uploads only that image: the server never reaches into a device
        const d = await fetchAttachment(devId, task.id, proposal.id, revision.revision, att.id);
        const upload = Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, "0")).join("");
        const parts = Math.max(1, Math.ceil(d.data.length / 180_000));
        for (let seq = 0; seq < parts; seq++) {
          const u = await api<{ error?: string }>("/api/shares/upload", "POST", { upload, seq, total: parts, data: d.data.slice(seq * 180_000, (seq + 1) * 180_000) });
          if (!u.ok) throw new Error(u.data?.error || "could not upload the image");
        }
        const r = await api<{ url?: string; error?: string }>("/api/shares", "POST", { ...owner, attachment: att.id, name: att.name, upload, mime: d.mime });
        if (!r.ok || !r.data?.url) throw new Error(r.data?.error || "could not make a shared link");
        out.set(att.id, r.data.url);
      }
      return out;
    },
    /** The invisible view counter (a 1×1 image). */
    tracker: async () => {
      const r = await api<{ url?: string; error?: string }>("/api/shares/tracker", "POST", owner);
      if (!r.ok || !r.data?.url) throw new Error(r.data?.error || "could not create the view counter");
      return r.data.url;
    },
  };
}

async function exportReport(src: ReportSource, prefs: ReportPrefs, mode: "auto" | "files") {
  const parts = reportParts(src, prefs.days);
  const hasImages = src.revision.attachments.some((a) => a.kind === "image");
  const links = mode === "auto" && prefs.images === "link" && hasImages ? await parts.links() : undefined;
  const images = mode === "files" ? "files" : links ? "links" : "inline";
  const loaded = await parts.load(images !== "links");
  const trackerUrl = prefs.trackViews ? await parts.tracker() : undefined;
  return buildReport(src.task, src.proposal, src.revision, loaded, { images, links, trackerUrl, includeDiff: prefs.includeDiff, includeNotes: prefs.includeNotes, omit: prefs.omit, stateLabel: stateLabel(src.proposal.state) });
}

/** The pull request description: the same content as the export, shaped for GitHub (see pullRequestBody). */
async function pullRequestReport(src: ReportSource, prefs: Pick<ReportPrefs, "images" | "trackViews" | "includeDiff" | "includeNotes" | "days" | "omit">) {
  const parts = reportParts(src, prefs.days);
  const hasImages = src.revision.attachments.some((a) => a.kind === "image");
  const links = prefs.images === "link" && hasImages ? await parts.links() : undefined;
  const loaded = await parts.load(false);
  const trackerUrl = prefs.trackViews ? await parts.tracker() : undefined;
  return pullRequestBody(src.task, src.proposal, src.revision, loaded, { images: links ? "links" : "none", links, trackerUrl, includeDiff: prefs.includeDiff, includeNotes: prefs.includeNotes, omit: prefs.omit, stateLabel: stateLabel(src.proposal.state) });
}

/** Which sections go in: the report's own parts, and each heading of the agent's explanation. Folded away until needed. */
function SectionPicker({ prefs, outline }: { prefs: ReportPrefs; outline: OutlineItem[] }) {
  const pr = prefs.scope === "pr";
  const kept = outline.filter((item) => prefs.keeps(item.id)).length;
  const set = (ids: string[], on: boolean) => ids.forEach((id) => prefs.keep(id, on));
  const explanation = outline.filter((item) => item.explanation);
  const row = (item: OutlineItem) => (
    <label key={item.id} class={"pr-export-check" + (item.explanation ? " pr-section-sub" : "")}>
      <input type="checkbox" checked={prefs.keeps(item.id)} onChange={(e) => prefs.keep(item.id, (e.currentTarget as HTMLInputElement).checked)} />
      <span class="pr-section-title"><span>{item.title}</span>{item.id === "diff" && pr && <small class="faint">GitHub shows them on the PR already</small>}</span>
    </label>
  );
  return (
    <Disclosure title="Sections" icon="file" flat meta={<span class="faint xs">{kept} of {outline.length}</span>}>
      <div class="pr-sections">
        <div class="pr-sections-quick">
          <Button sm ghost onClick={() => set(outline.map((x) => x.id), true)}>Keep all</Button>
          {explanation.length > 0 && <Button sm ghost onClick={() => { set(outline.map((x) => x.id), false); set(explanation.map((x) => x.id), true); }}>Explanation only</Button>}
        </div>
        {outline.filter((item) => !item.explanation).slice(0, 1).map(row)}
        {explanation.length > 0 && <div class="pr-sections-group faint xs">Explanation</div>}
        {explanation.map(row)}
        {outline.filter((item) => !item.explanation).slice(1).map(row)}
      </div>
    </Disclosure>
  );
}

/** The options of a report, identical wherever a report is made (Export sheet, pull request description). */
function ReportOptionsPanel({ prefs, imageCount, outline, onManage }: { prefs: ReportPrefs; imageCount: number; outline: OutlineItem[]; onManage?: () => void }) {
  const pr = prefs.scope === "pr";
  const linking = imageCount > 0 && prefs.images === "link";
  return (
    <div class="pr-export-opts">
      {imageCount > 0 && <div class="seg pr-export-seg" role="group" aria-label="Images">
        <button type="button" aria-pressed={prefs.images === "link"} onClick={() => prefs.setImages("link")}>Link images</button>
        {pr ? <button type="button" aria-pressed={prefs.images === "none"} onClick={() => prefs.setImages("none")}>Leave out images</button>
          : <button type="button" aria-pressed={prefs.images === "embed"} onClick={() => prefs.setImages("embed")}>Embed images</button>}
      </div>}
      <label class="pr-export-check"><input type="checkbox" checked={prefs.trackViews} onChange={(e) => prefs.setTrackViews((e.currentTarget as HTMLInputElement).checked)} />Track views</label>
      {prefs.trackViews && <p class="pr-export-note small">Adds an invisible 1×1 image that counts views; nothing visible is added. GitHub proxies and caches images, so counts may show GitHub’s servers and undercount readers.</p>}
      {linking && <p class="pr-export-note small">{pr ? "GitHub cannot show embedded images, so images go in as public links." : "Linked images add image fetches; sites such as GitHub may proxy or cache them."}</p>}
      {(prefs.trackViews || linking) && <div class="pr-export-note small">
        <span class="pr-export-days">Shared links expire after
          <Select sm inline label="Shared link lifetime" value={String(prefs.days)} onChange={(raw) => prefs.setDays(Number(raw))}
            options={[1, 7, 30, 90, 365].map((d) => ({ value: String(d), label: d === 1 ? "1 day" : d === 365 ? "1 year" : `${d} days` }))} />
        </span>
        <a href={href(["shares"])} onClick={onManage}>Manage shared assets and views</a>
      </div>}
      <SectionPicker prefs={prefs} outline={outline} />
    </div>
  );
}

function ExportSheet({ devId, task, proposal, revision, onClose, onPrint }: {
  devId: string; task: ContinuousTaskSummary; proposal: ContinuousProposal; revision: PatchRevision; onClose: () => void; onPrint: () => void;
}) {
  const prefs = useReportPrefs("export");
  const [busy, setBusy] = useState("");
  const images = revision.attachments.filter((a) => a.kind === "image").length;
  const embed = prefs.images === "embed";
  const build = (mode: "auto" | "files") => exportReport({ devId, task, proposal, revision }, prefs, mode);
  const run = (id: string, done: string, work: () => Promise<unknown>) => async () => {
    setBusy(id);
    try { await work(); toast(done); onClose(); }
    catch (error) { if ((error as Error).name !== "AbortError") toast((error as Error).message || "That did not work", true); }
    finally { setBusy(""); }
  };
  const canShare = typeof navigator.share === "function";
  const imageHint = !images ? "" : embed ? `${images} image${images === 1 ? "" : "s"} embedded` : `${images} image${images === 1 ? "" : "s"} as public links`;
  const Item = ({ id, icon, label, hint, onClick, disabled }: { id: string; icon: Parameters<typeof Icon>[0]["name"]; label: string; hint?: string; onClick: () => void; disabled?: boolean }) => (
    <button type="button" class="menu-item" disabled={!!busy || disabled} onClick={onClick}>
      {busy === id ? <Spinner /> : <Icon name={icon} size={16} />}<span>{label}{hint && <small class="faint">{hint}</small>}</span>
    </button>
  );
  return (
    <Sheet title="Export this report" onClose={onClose}>
      <div class="menu-list">
        <ReportOptionsPanel prefs={prefs} imageCount={images} outline={reportOutline(proposal, revision)} onManage={onClose} />
        <div class="menu-label">Copy</div>
        <Item id="md" icon="copy" label="Copy as Markdown" hint={imageHint || "For a PR, an issue or notes"}
          onClick={run("md", "Report copied as Markdown", () => copyLater(["text/plain"], build("auto").then((r) => ({ "text/plain": r.markdown }))))} />
        <Item id="rich" icon="copy" label="Copy for docs and email" hint={`Formatted${imageHint ? `, ${imageHint}` : ""}: paste into a doc, wiki, chat or mail`}
          onClick={run("rich", "Report copied with formatting", () => copyLater(["text/html", "text/plain"], build("auto").then((r) => ({ "text/html": r.html, "text/plain": r.markdown }))))} />
        {revision.diff && <Item id="diff" icon="changes" label="Copy the diff" onClick={run("diff", "Diff copied", () => navigator.clipboard.writeText(revision.diff))} />}
        <div class="menu-label">Save</div>
        <Item id="zip" icon="download" label="Download .zip" hint={`Markdown${images ? ", image files" : ""}${revision.diff ? " and the .patch" : ""}: ready for a repo or wiki`}
          onClick={run("zip", "Report downloaded", async () => { const r = await build("files"); saveFile(`${r.fileName}.zip`, reportZip(r, prefs.includeDiff ? revision.diff : ""), "application/zip"); })} />
        <Item id="mdfile" icon="download" label="Download Markdown (.md)" hint={imageHint || undefined}
          onClick={run("mdfile", "Report downloaded", async () => { const r = await build("auto"); saveFile(`${r.fileName}.md`, r.markdown, "text/markdown"); })} />
        {revision.diff && <Item id="patch" icon="download" label="Download .patch" hint="Apply it with git apply"
          onClick={run("patch", "Patch downloaded", async () => saveFile(`${slug(proposal.title)}.patch`, revision.diff.endsWith("\n") ? revision.diff : revision.diff + "\n", "text/x-diff"))} />}
        <Item id="print" icon="printer" label="Print or save as PDF" onClick={() => { onClose(); onPrint(); }} />
        {canShare && <><div class="menu-label">Share</div>
          <Item id="share" icon="share" label="Share…" hint="To another app on this device, as a Markdown file"
            onClick={run("share", "Shared", async () => {
              const r = await build("auto");
              const file = new File([r.markdown], `${r.fileName}.md`, { type: "text/markdown" });
              if (navigator.canShare?.({ files: [file] })) await navigator.share({ title: r.title, files: [file] });
              else await navigator.share({ title: r.title, text: r.markdown });
            })} /></>}
      </div>
    </Sheet>
  );
}
// ---------------------------------------------------------------- the page
type PatchDetail = { task: ContinuousTaskSummary; proposal: ContinuousProposal };
type Tab = "overview" | "changes" | "activity";

const ago = (t: number) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleDateString(); };

export function ContinuousPatchPage({ devId, wsId, base, route, taskId, proposalId }: { devId: string; wsId: string; base: string[]; route: { q: URLSearchParams }; taskId: string; proposalId: string }) {
  const valid = /^[0-9a-f]{16}$/.test(taskId) && /^[0-9a-f]{16}$/.test(proposalId);
  const detail = useLoad<PatchDetail>(() => valid ? rpc(devId, "continuous.patch", { task: taskId, proposal: proposalId }) : Promise.reject(new Error("This patch link is invalid")),
    [devId, taskId, proposalId], 5000, (event) => event.t === "changed" && event.dev === devId && event.ws === wsId && event.ev === "continuous");
  const here = [...base, "patch", taskId, proposalId];
  const wsBase = base.slice(0, -2); // base is …/agent/continuous
  const tab = (["overview", "changes", "activity"].includes(route.q.get("v") ?? "") ? route.q.get("v") : "overview") as Tab;
  const selectedFile = route.q.get("file") ?? "";
  const revParam = Number(route.q.get("rev") ?? "") || 0;
  const [split, setSplit] = useFlag("patchSplit", false);
  const [wrap, setWrap] = useWrap();
  const [branch, setBranch] = useState("");
  const [pushAfterApproval, setPushAfterApproval] = useState(false);
  const [createPullRequest, setCreatePullRequest] = useState(false);
  const [prBase, setPrBase] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [pushRemote, setPushRemote] = useState("");
  const prPrefs = useReportPrefs("pr");
  const [reviewCollapsed, setReviewCollapsed] = useFlag("patchReviewCollapsed", false);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [EditFileScreen, setEditFileScreen] = useState<EditFileScreenComponent | null>(null);
  const proposal = detail.data?.proposal, task = detail.data?.task;
  const githubPath = `/api/github/workspaces/${encodeURIComponent(devId)}/${encodeURIComponent(wsId)}`;
  const githubRepo = useLoad<{ repository: { owner: string; repo: string; connectionId: number } | null }>(async () => {
    const result = await api<{ repository: { owner: string; repo: string; connectionId: number } | null }>(githubPath);
    if (!result.ok) throw new Error((result.data as any)?.error ?? "Could not load the GitHub repository link");
    return result.data;
  }, [devId, wsId]);
  const githubLinked = !!githubRepo.data?.repository;
  const githubBranches = useLoad<{ branches: { name: string }[] }>(async () => {
    if (!githubLinked) return { branches: [] };
    const result = await api<{ branches: { name: string }[] }>(`${githubPath}/branches`);
    if (!result.ok) throw new Error((result.data as any)?.error ?? "Could not load GitHub branches");
    return result.data;
  }, [devId, wsId, githubLinked, githubRepo.data?.repository?.connectionId]);
  const gitRemotes = useLoad<{ name: string; githubRepo: string | null }[]>(() => rpc(devId, "git.remotes", { ws: wsId }), [devId, wsId]);
  const latest = proposal?.revisions.at(-1);
  const revision = proposal?.revisions.find((r) => r.revision === revParam) ?? latest;
  const viewingOld = !!revision && !!latest && revision.revision !== latest.revision;
  usePageTitle(proposal?.title, "Patch");
  useFocusView(); // on a phone the patch gets the whole screen; "All patches" leads back

  useEffect(() => {
    if (!editing || !latest) return;
    let current = true;
    void import("./patchedit.tsx").then((module) => {
      if (current) setEditFileScreen(() => module.EditFileScreen);
    }, (error) => {
      if (current) { toast(`Could not load the code editor: ${(error as Error).message}`, true); setEditing(null); }
    });
    return () => { current = false; };
  }, [editing, latest?.revision]);

  const files = useMemo(() => (revision ? splitDiff(revision.diff, revision.files) : []), [revision?.diff, revision?.revision]);
  const sections = useMemo(() => (revision ? diffSections(revision.diff) : []), [revision?.diff]);
  const previous = useMemo(() => {
    const i = proposal && revision ? proposal.revisions.indexOf(revision) : -1;
    const prev = i > 0 ? proposal!.revisions[i - 1]! : undefined;
    if (!prev) return undefined;
    const pf = splitDiff(prev.diff, prev.files), ps = diffSections(prev.diff);
    return { revision: prev.revision, files: pf.map((f, k) => ({ path: f.path, text: ps[k] ?? "" })) };
  }, [proposal?.revisions.length, revision?.revision]);
  const comments = revision?.reviewComments ?? [];
  const attachments = revision?.attachments ?? [];
  const reviewable = !!proposal && ["pending", "over-limit", "error"].includes(proposal.state);
  const current = reviewable && !viewingOld; // comments and edits go to the latest revision only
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
    setPushAfterApproval(false);
    setCreatePullRequest(false);
    setPrTitle(proposal.title);
  }, [proposalId, proposal?.title]);
  useEffect(() => { prPrefs.setOmit([]); }, [proposalId, latest?.revision]); // section choices belong to one revision's headings

  useEffect(() => {
    const names = githubBranches.data?.branches.map((item) => item.name) ?? [];
    if (!names.length) return;
    const available = names.filter((name) => name !== branch);
    if (!available.includes(prBase)) setPrBase(available.includes(task?.baseBranch ?? "") ? task!.baseBranch : available.includes("main") ? "main" : available[0] ?? "");
  }, [githubBranches.data, task?.baseBranch, branch]);

  useEffect(() => {
    const remotes = gitRemotes.data ?? [];
    if (!remotes.length) return;
    const repo = githubRepo.data?.repository;
    const repoName = repo && `${repo.owner}/${repo.repo}`.toLowerCase();
    const match = repoName ? remotes.find((item) => item.githubRepo?.toLowerCase() === repoName) : undefined;
    const selected = remotes.find((item) => item.name === pushRemote);
    if (match && selected?.githubRepo?.toLowerCase() !== repoName) setPushRemote(match.name);
    else if (!selected) setPushRemote(match?.name ?? remotes.find((item) => item.name === "origin")?.name ?? remotes[0]!.name);
  }, [gitRemotes.data, githubRepo.data?.repository?.owner, githubRepo.data?.repository?.repo, createPullRequest]);

  const open = (v: Tab, file?: string) => go(here, { v: v === "overview" ? undefined : v, ...(file ? { file } : {}), ...(viewingOld && revision ? { rev: String(revision.revision) } : {}) });
  const showRevision = (n: number) => { setRevisionsOpen(false); go(here, { v: tab === "overview" ? undefined : tab, ...(latest && n !== latest.revision ? { rev: String(n) } : {}) }); };

  /**
   * The PR description: the same report as Export, with the options chosen under "Description". If public image links or the view counter
   * cannot be made, the PR still opens with the text alone; if even the notes cannot be read from the device, with the summary.
   */
  const describePullRequest = async (approvedBranch: string) => {
    if (!task || !proposal || !latest) return "";
    const src: ReportSource = { devId, task, proposal: { ...proposal, branch: approvedBranch, state: "approved" }, revision: latest };
    try {
      const r = await pullRequestReport(src, prPrefs);
      if (r.dropped.length) toast(`The description was too long for GitHub, so it leaves out ${r.dropped.join(" and ")}`);
      return r.body;
    } catch (error) {
      toast(`Opening the PR without ${prPrefs.trackViews ? "the view counter or " : ""}image links: ${(error as Error).message}`, true);
      try { return (await pullRequestReport(src, { ...prPrefs, images: "none", trackViews: false })).body; }
      catch { return latest.summary || proposal.title; }
    }
  };
  const action = async (name: "approve" | "publish" | "rework" | "reject" | "delete") => {
    if (!proposal || !task) return;
    setBusy(true);
    try {
      if (name === "approve") {
        await rpc(devId, "continuous.approve", { task: task.id, proposal: proposal.id, branch });
        if (pushAfterApproval || createPullRequest) {
          try {
            const result = await rpc<{ remote: string }>(devId, "continuous.publish", { task: task.id, proposal: proposal.id, ...(createPullRequest ? { remote: pushRemote } : {}) });
            if (createPullRequest) {
              try {
                const body = await describePullRequest(branch);
                const response = await api<{ pull: { number: number } }>(`${githubPath}/pulls`, "POST", { title: prTitle.trim(), body, head: branch, base: prBase });
                if (!response.ok) throw new Error((response.data as any)?.error ?? "GitHub could not create the pull request");
                toast(`Approved, pushed to ${result.remote}, and created PR #${response.data.pull.number}`);
              } catch (error) { toast(`Branch ${branch} was approved and pushed, but GitHub could not create its PR: ${(error as Error).message}`, true); }
            } else toast(`Approved and pushed ${branch} to ${result.remote}`);
          } catch (error) { toast(`Branch ${branch} was approved locally, but push failed: ${(error as Error).message}`, true); }
        } else toast(`Created local branch ${branch}`);
      }
      else if (name === "publish") {
        const result = await rpc<{ remote: string; alreadyPublished: boolean }>(devId, "continuous.publish", { task: task.id, proposal: proposal.id, ...(pushRemote ? { remote: pushRemote } : {}) });
        toast(result.alreadyPublished ? `${branch} is already published` : `Pushed ${proposal.branch} to ${result.remote}`);
      }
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
  const dropFile = async (file: string) => {
    if (!task || !proposal || !latest) return;
    if (!confirm(`Drop the patch's changes to ${file}? The file goes back to how it is on the base commit, as a new revision (${latest.revision + 1}).`)) return;
    try { await rpc(devId, "continuous.patch.edit", { task: task.id, proposal: proposal.id, file, revert: true, revision: latest.revision }); toast(`Saved as revision ${latest.revision + 1}`); await detail.reload(); }
    catch (error) { toast((error as Error).message, true); }
  };
  const dropHunks = async (hunks: { file: string; hunk: number }[]) => {
    if (!task || !proposal || !latest || !hunks.length) return;
    setBusy(true);
    try {
      await rpc(devId, "continuous.patch.edit", { task: task.id, proposal: proposal.id, revision: latest.revision, hunks });
      toast(`Saved revision ${latest.revision + 1} with ${hunks.length} hunk${hunks.length === 1 ? "" : "s"} rejected`);
      await detail.reload();
    } catch (error) { toast((error as Error).message, true); throw error; }
    finally { setBusy(false); }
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
    task, proposal, revisionLimit: latest?.withinLimit ?? true, hasDiff: !!latest?.diff, reviewable, busy, uploading, comment, setComment, branch, setBranch, pushAfterApproval, setPushAfterApproval,
    createPullRequest, setCreatePullRequest: (value) => { setCreatePullRequest(value); if (value) setPushAfterApproval(true); }, githubLinked,
    githubRepository: githubRepo.data?.repository ? `${githubRepo.data.repository.owner}/${githubRepo.data.repository.repo}` : "",
    githubBranches: githubBranches.data?.branches.map((item) => item.name) ?? [], githubBranchesError: githubBranches.error, githubBranchesLoading: githubBranches.loading,
    githubRemotes: gitRemotes.data ?? [], gitRemotesError: gitRemotes.error, gitRemotesLoading: gitRemotes.loading, pushRemote, setPushRemote,
    prBase, setPrBase, prTitle, setPrTitle, prPrefs, outline: latest ? reportOutline(proposal, latest) : [], imageCount: (latest?.attachments ?? []).filter((a) => a.kind === "image").length,
    commentCount: latest?.reviewComments?.length ?? 0, attachCount: (latest?.attachments ?? []).filter((a) => a.source === "reviewer").length, onAction: (a) => void action(a), onAttach: (i) => void attachScreenshots(i), canAttach: task.agent !== "antigravity",
    onOpenGithub: () => go([...wsBase, "git"], { g: "pulls" }),
  };
  const loose = revision && doc ? attachments.filter((a) => a.kind === "image" && !doc.used.has(a.id)) : [];
  const notes = revision ? attachments.filter((a) => a.kind === "text") : [];
  const many = proposal.revisions.length > 1;

  return (
    <div class="pr">
      <header class="pr-head">
        <a class="pr-back" href={href(base)}><Icon name="chevron-left" size={16} />All patches</a>
        <h1 class="pr-title">{proposal.title}</h1>
        <div class="pr-meta">
          <Badge tone={stateTone(proposal.state)}>{stateLabel(proposal.state)}</Badge>
          {revision && <><span class="pr-chip"><span class="add">+{added}</span> <span class="del">−{removed}</span></span><span class="pr-chip">{revision.files.length} file{revision.files.length === 1 ? "" : "s"}</span><span class="pr-chip" title="Changed code lines against the limit for this run">{revision.codeLines} / {task.maxCodeLines} lines</span></>}
          {revision && (many
            ? <button type="button" class={"pr-chip pr-revpick" + (viewingOld ? " old" : "")} onClick={() => setRevisionsOpen(true)} aria-label={`Revision ${revision.revision} of ${proposal.revisions.length}. Show all revisions`}>Rev {revision.revision} of {proposal.revisions.length}<Icon name="chevron-down" size={12} /></button>
            : <span class="pr-chip faint">#{proposal.iteration} · base <code>{proposal.baseCommit.slice(0, 8)}</code></span>)}
          {revision?.author === "reviewer" && <Badge>Edited by you</Badge>}
          <span class="pr-head-actions">
            {revision && <button type="button" class="btn btn-sm pr-export" onClick={() => setExporting(true)} title="Copy, download, print or share this report"><Icon name="share" size={14} />Export</button>}
            <button type="button" class="btn btn-sm btn-ghost pr-refresh" onClick={() => void detail.reload()} aria-label="Refresh"><Icon name="refresh" size={14} /></button>
          </span>
        </div>
        {(proposal.promptTitle || task.promptPreview) && <p class="pr-from"><span class="faint">From the prompt</span> {proposal.promptTitle || task.promptPreview}</p>}
      </header>

      <nav class="pr-tabs" aria-label="Patch sections">
        {([["overview", "Overview"], ["changes", `Changes${files.length ? ` · ${files.length}` : ""}`], ["activity", "Activity"]] as [Tab, string][]).map(([id, label]) => (
          <a key={id} href={href(here, { v: id === "overview" ? undefined : id, ...(viewingOld && revision ? { rev: String(revision.revision) } : {}) })} aria-current={tab === id ? "page" : undefined}>{label}{id === "changes" && comments.length > 0 && <span class="pr-dot" title={`${comments.length} comments`} />}</a>
        ))}
      </nav>

      <div class="pr-body">
        {viewingOld && latest && <Notice tone="warn">You are looking at revision {revision!.revision}. Review, comments and edits apply to the latest, revision {latest.revision}. <button type="button" class="btn-link" onClick={() => showRevision(latest.revision)}>Show the latest</button></Notice>}
        {proposal.currentWork && <Notice tone="accent">{proposal.state === "reworking" ? "Reworking: " : "Working: "}{proposal.currentWork}</Notice>}
        {task.state === "waiting-quota" && <Notice tone="warn">The provider asked the CLI to retry. Doroko will check again {task.nextCheckAt ? `at ${new Date(task.nextCheckAt).toLocaleString()}` : "soon"} and carry on by itself.</Notice>}
        {proposal.error && <Notice tone="warn">{proposal.error}</Notice>}
        {revision && !revision.withinLimit && <Notice tone="danger">This revision changes more than the {task.maxCodeLines} code lines allowed for this run. Send it back for rework, or edit it here, to make it smaller.</Notice>}

        <div class={"pr-grid" + (reviewCollapsed ? " pr-review-collapsed" : "")}>
          <main class="pr-main">
            {reviewCollapsed && <div class="pr-review-reopen"><button type="button" class="btn btn-sm btn-ghost" aria-controls="pr-review-panel" aria-expanded="false" onClick={() => setReviewCollapsed(false)}><Icon name="chevron-left" size={14} />Show review</button></div>}
            {!revision && <div class="pr-card"><b>The agent is preparing this patch.</b><p class="faint small">The explanation, the changes and any images show up here as soon as the first version is ready.</p></div>}

            {revision && tab === "overview" && <>
              <Fold id="doc" title="What this patch does" label="What this patch does" meta={doc?.placeholder ? <Badge>No explanation saved</Badge> : undefined}>
                <div class="doc pr-doc">
                  {doc?.placeholder ? <p class="faint">This patch was saved before explanation documents existed.</p>
                    : <Markdown text={doc?.text ?? ""} img={(path, alt) => {
                      const id = /^attachment\/([0-9a-f]{16})$/.exec(path)?.[1];
                      const att = id ? attachments.find((a) => a.id === id) : undefined;
                      return att && ctx ? <Figure ctx={ctx} att={att} caption={alt} quiet /> : <span class="faint">[image: {alt || path}]</span>;
                    }} />}
                </div>
              </Fold>
              {files.length > 0 && <Fold id="files" title="Changed files" meta={<span class="faint xs">{files.length} · +{added} −{removed}</span>}>
                <FileList files={files} comments={comments} onPick={(p) => open("changes", p)} />
                <Button sm onClick={() => open("changes")}>Review all changes<Icon name="chevron-right" size={14} /></Button>
              </Fold>}
              {ctx && loose.length > 0 && <Fold id="images" title="More images" meta={<span class="faint xs">{loose.length}</span>}>
                <div class="pr-figures">{loose.map((a) => <Figure key={a.id} ctx={ctx} att={a} />)}</div>
              </Fold>}
              {ctx && notes.length > 0 && <Fold id="notes" title="Notes and CLI output" meta={<span class="faint xs">{notes.length}</span>}>
                {notes.map((a) => <TextAttachment key={a.id} ctx={ctx} att={a} />)}
              </Fold>}
              {comments.length > 0 && <Fold id="comments" title="Line comments" meta={<span class="faint xs">{comments.length}</span>}>
                <ul class="pr-comment-list">{comments.map((c) => <li key={c.id}><button type="button" class="btn-link mono small" onClick={() => open("changes", c.file)}>{c.file}:{c.line}</button><span class="faint xs"> {c.side}</span><p>{c.text}</p></li>)}</ul>
              </Fold>}
              {revision.feedback && <Fold id="feedback" title="Feedback this revision was sent back with" defaultOpen={false}>
                <pre class="pr-text">{revision.feedback}</pre>
              </Fold>}
            </>}

            {revision && tab === "changes" && <PatchChanges key={`${proposal.id}-${revision.revision}`} proposalId={proposal.id} files={files} sections={sections} previous={previous} comments={comments} canComment={current} onAdd={addInlineComment}
              canEdit={current} onEdit={setEditing} onDrop={(f) => void dropFile(f)} onDropHunks={dropHunks} wsBase={wsBase} focusFile={selectedFile || undefined} split={split} setSplit={setSplit} wrap={wrap} setWrap={setWrap} />}

            {tab === "activity" && <RunHistory activity={proposal.activity} />}
          </main>

          <aside id="pr-review-panel" class="pr-side" aria-label="Review" hidden={reviewCollapsed}>
            <div class="pr-card"><div class="pr-card-head"><h2>Review</h2><Badge tone={stateTone(proposal.state)}>{stateLabel(proposal.state)}</Badge><button type="button" class="btn btn-sm btn-ghost pr-collapse-review" title="Collapse to give the diff more room" aria-controls="pr-review-panel" aria-expanded="true" onClick={() => setReviewCollapsed(true)}><Icon name="chevron-right" size={14} />Collapse</button></div><ReviewForm {...formProps} /></div>
          </aside>
        </div>
      </div>

      <div class="pr-bar">
        {reviewable
          ? <Button primary block onClick={() => setSheet(true)}>Review this patch{formProps.commentCount ? ` · ${formProps.commentCount} comment${formProps.commentCount === 1 ? "" : "s"}` : ""}</Button>
          : <div class="pr-bar-status"><Badge tone={stateTone(proposal.state)}>{stateLabel(proposal.state)}</Badge>{proposal.state === "rejected" ? <Button sm danger disabled={busy} onClick={() => void action("delete")}>Delete</Button> : proposal.branch ? <><span class="mono small truncate">{proposal.publishedAt ? `Pushed to ${proposal.publishedRemote || "remote"}` : proposal.branch}</span>{!proposal.publishedAt && <Button sm primary disabled={busy} onClick={() => void action("publish")}>Push</Button>}</> : null}</div>}
      </div>

      {sheet && <Sheet title="Review this patch" onClose={() => setSheet(false)}><ReviewForm {...formProps} /></Sheet>}
      {revisionsOpen && <Sheet title="Revisions" onClose={() => setRevisionsOpen(false)}>
        <div class="menu-list">{[...proposal.revisions].reverse().map((r) => (
          <button type="button" key={r.revision} class={"menu-item" + (r.revision === revision?.revision ? " on" : "")} aria-current={r.revision === revision?.revision ? "true" : undefined} onClick={() => showRevision(r.revision)}>
            <Icon name={r.author === "reviewer" ? "pencil" : "agent"} size={16} />
            <span>Revision {r.revision}{r.revision === latest?.revision ? " · latest" : ""}<small class="faint">{r.author === "reviewer" ? "Edited by you" : "By the agent"} · {ago(r.createdAt)} · {r.files.length} file{r.files.length === 1 ? "" : "s"} · {r.codeLines} code lines</small></span>
          </button>
        ))}</div>
      </Sheet>}
      {exporting && revision && <ExportSheet devId={devId} task={task} proposal={proposal} revision={revision} onClose={() => setExporting(false)}
        onPrint={async () => {
          // print the overview, with its images loaded first
          open("overview");
          await Promise.allSettled(attachments.filter((a) => a.kind === "image").map((a) => fetchAttachment(devId, task.id, proposal.id, revision.revision, a.id)));
          setTimeout(() => window.print(), 300);
        }} />}
      {editing && latest && (EditFileScreen
        ? <EditFileScreen devId={devId} task={task} proposal={proposal} revision={latest.revision} file={editing} onClose={() => setEditing(null)}
            onSaved={async () => { setEditing(null); go(here, { v: "changes", file: editing }); await detail.reload(); }} />
        : <div class="pe-load" role="status"><Spinner />Loading code editor…</div>)}
    </div>
  );
}
