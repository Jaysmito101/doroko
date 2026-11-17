import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ContinuousTaskSummary, ContinuousProposalSummary, ContinuousProposal, PatchReviewComment, ProposalActivity, ReviewAttachment, WorkspaceNote } from "../shared/continuous.ts";
import type { AgentUsage } from "../shared/agentusage.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { fileSuggester } from "./chat/file-suggester.ts";
import { Composer, type Outgoing } from "./chat/composer.tsx";
import { prepareImage, uploadImage } from "./chat/images.ts";
import { Markdown } from "./chat/Markdown.tsx";
import { type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { Badge, Button, Card, Disclosure, Empty, ErrorBox, Field, IconButton, Item, List, Notice, Sheet, Spinner } from "./ui.tsx";
import { go } from "./router.ts";

type Branch = { name: string; current: boolean; remote: boolean };
const id = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (value) => value.toString(16).padStart(2, "0")).join("");
const runningState = (state: string) => state === "running" || state === "waiting-quota";
const stateTone = (state: string) => state === "running" || state === "pending" ? "accent" : state === "waiting-quota" || state === "waiting-review" || state === "over-limit" || state === "error" ? "warn" : state === "approved" ? "ok" : "neutral";
const runErrorHint = (error: string) => /--ask-for-approval/.test(error)
  ? "The device daemon sent a Codex option this CLI does not accept. Update Doroko on the device, then resume this patch."
  : /\.cmd\/.bat shim|\.cmd or \.bat/i.test(error)
    ? "This Windows install resolved to a command shim. The updated daemon prefers the native .exe when it is available; update the daemon and resume this patch."
    : /native Windows executable was not found/i.test(error)
      ? "Doroko could not find a native Windows executable for this CLI. Install its .exe or add its folder to PATH, then resume this patch."
    : "";

async function uploadSetup(devId: string, data: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  if (bytes.byteLength > 256 * 1024) throw new Error("The setup is larger than 256 KiB. Shorten the work prompts.");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const encoded = btoa(binary), size = 12 * 1024, parts = Array.from({ length: Math.ceil(encoded.length / size) }, (_, i) => encoded.slice(i * size, (i + 1) * size));
  const upload = id(); let next = 0;
  const worker = async () => {
    while (next < parts.length) {
      const seq = next++;
      await rpc(devId, "continuous.upload", { upload, seq, total: parts.length, data: parts[seq] });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, parts.length) }, worker));
  return upload;
}

export function ContinuousPanel({ devId, wsId, installed, base }: { devId: string; wsId: string; installed: AgentInfo[]; base: string[] }) {
  const choice = useAgentChoice(devId, installed);
  const tasks = useLoad<ContinuousTaskSummary[]>(() => rpc(devId, "continuous.list", { ws: wsId }), [devId, wsId], 4000,
    (event) => event.t === "changed" && event.dev === devId && event.ws === wsId && event.ev === "continuous");
  const branches = useLoad<Branch[]>(() => rpc(devId, "git.branches", { ws: wsId }), [devId, wsId]);
  const status = useLoad<{ branch: string }>(() => rpc(devId, "git.status", { ws: wsId }), [devId, wsId]);
  const usage = useLoad<AgentUsage[]>(() => rpc(devId, "agents.usage"), [devId], 60_000);
  const [prompts, setPrompts] = useState<{ id: string; title: string; text: string; files: string[]; images: { id: string; name: string }[] }[]>([]);
  const [baseBranch, setBaseBranch] = useState("");
  const [maxActiveItems, setMaxActiveItems] = useState(5);
  const [maxCodeLines, setMaxCodeLines] = useState(400);
  const [starting, setStarting] = useState(false);
  const off = installed.length > 0 && installed.every((agent) => agent.enabled === false);
  const caps = installed.find((agent) => agent.id === choice.sel);
  const unsupportedImages = choice.sel === "antigravity" && prompts.some((prompt) => prompt.images.length > 0);
  const activeTask = tasks.data?.find((task) => runningState(task.state));
  const otherBusy = useLoad<{ mode: string; ws: string } | null>(() => rpc(devId, "agent.status"), [devId], 5000);
  const activeUsage = usage.data?.find((item) => item.id === choice.sel);

  useEffect(() => {
    if (baseBranch || !branches.data) return;
    const current = branches.data.find((branch) => branch.name === status.data?.branch)?.name;
    setBaseBranch(current || branches.data.find((branch) => branch.current && !branch.remote)?.name || branches.data.find((branch) => !branch.remote)?.name || "");
  }, [status.data?.branch, branches.data]);

  const addPrompt = async (outgoing: Outgoing) => {
    if (prompts.length >= 24) { toast("A run can use up to 24 work prompts", true); return false; }
    const imageCount = prompts.reduce((count, prompt) => count + prompt.images.length, 0);
    if (imageCount + outgoing.images.length > 6) { toast("A run can use up to six prompt images", true); return false; }
    const text = outgoing.text.trim();
    const title = (text.split(/\r?\n/)[0] || outgoing.mentions[0] || outgoing.images[0]?.name || "Workspace reference").slice(0, 100);
    const images: { id: string; name: string }[] = [];
    try { for (const image of outgoing.images) images.push({ id: await uploadImage(devId, image.blob), name: image.name }); }
    catch (error) { toast((error as Error).message, true); return false; }
    setPrompts((current) => [...current, { id: id(), title, text, files: outgoing.mentions, images }]);
    return true;
  };

  const start = async () => {
    if (!prompts.length || !baseBranch || starting) return;
    setStarting(true);
    try {
      const upload = await uploadSetup(devId, { agent: choice.sel, prompts, baseBranch, maxActiveItems, maxCodeLines, ...choice.options });
      await rpc(devId, "continuous.start", { ws: wsId, upload });
      toast("Continuous development started");
      setPrompts([]); void tasks.reload();
    } catch (error) { toast((error as Error).message, true); }
    finally { setStarting(false); }
  };

  const taskAction = async (task: ContinuousTaskSummary, action: "pause" | "resume" | "stop" | "delete") => {
    try {
      await rpc(devId, `continuous.${action}`, { task: task.id });
      if (action === "delete") toast("Continuous run deleted");
      void tasks.reload(); void otherBusy.reload();
    } catch (error) { toast((error as Error).message, true); }
  };

  const openPatch = async (task: ContinuousTaskSummary, proposal: ContinuousProposalSummary) => {
    go([...base, "patch", task.id, proposal.id]);
  };

    if (branches.error && !branches.loading && /not a git repository/i.test(branches.error)) return <div class="pad"><Notice tone="warn">Continuous development needs a Git workspace so each patch can be based on a branch and reviewed safely.</Notice></div>;
  if (tasks.error && /invalid request|unknown method/i.test(tasks.error)) return <div class="pad"><Notice tone="warn">Update the device daemon to use continuous development and workspace notes (<span class="mono">doroko update</span> on the device).</Notice></div>;

  return (
    <div class="continuous-pane">
      <header class="section-head continuous-head">
        <h2 class="eyebrow">Continuous development</h2>
        {activeTask && <div class="row"><Badge tone={stateTone(activeTask.state)}>{activeTask.state === "waiting-quota" ? "waiting to retry" : activeTask.state}</Badge>
          {activeTask.state === "running" || activeTask.state === "waiting-quota" ? <Button sm onClick={() => void taskAction(activeTask, "pause")}>Pause</Button> : <Button sm primary onClick={() => void taskAction(activeTask, "resume")}>Resume</Button>}
          {activeTask.state !== "paused" && <Button sm danger onClick={() => void taskAction(activeTask, "stop")}>Stop</Button>}
        </div>}
      </header>

      {otherBusy.data && (otherBusy.data.mode !== "continuous development" || otherBusy.data.ws !== wsId) && <Notice tone="warn">{otherBusy.data.mode === "continuous development" ? "A continuous run is active in another workspace. Open that workspace to pause or stop it." : `Another agent is active in ${otherBusy.data.mode} mode. Pause or stop it before starting continuous development.`}</Notice>}
      {off && <Notice tone="warn">Agent sessions are switched off on this device. Run <span class="mono">doroko agents on</span> on the device to enable them.</Notice>}
      {tasks.error && !/invalid request|unknown method/i.test(tasks.error) && <ErrorBox msg={tasks.error} retry={tasks.reload} />}

      <div class="continuous-columns">
        <Card class="continuous-setup">
          <h3>Run setup</h3>
          <p class="faint small">Providers run with full CLI permissions. Continuous development keeps each proposal in a separate worktree for review.</p>
          <AgentPicker choice={choice} installed={installed} />
          <Field label={`Work prompts (${prompts.length}/24)`} hint="Add instructions, @files or images. Each iteration picks one prompt at random.">
            <List>
              {prompts.map((prompt) => <Item col key={prompt.id}>
                <div class="continuous-ref-row"><b>{prompt.title}</b><Button sm ghost aria-label={`Remove ${prompt.title}`} onClick={() => setPrompts((items) => items.filter((item) => item.id !== prompt.id))}>Remove</Button></div>
                {prompt.text && <span class="faint xs continuous-prompt-text">{prompt.text}</span>}
                {(prompt.files.length > 0 || prompt.images.length > 0) && <span class="faint xs">{[...prompt.files.map((file) => `@${file}`), ...prompt.images.map((image) => `Image: ${image.name}`)].join(" · ")}</span>}
              </Item>)}
              {!prompts.length && <Item col><b>No prompts added</b><span class="item-sub">Add an instruction, improvement idea, repo question or visual reference.</span></Item>}
            </List>
            {prompts.length < 24 && <Composer id={`continuous-prompt-${wsId}`} maxLength={8000} suggestFiles={fileSuggester(devId, wsId)} allowImages={caps?.images !== false} onSend={addPrompt} placeholder="Add a work prompt…" tools={<span class="faint xs">Text, @files{caps?.images !== false ? " and images" : ""} · Enter adds it to the prompt list</span>} />}
            {unsupportedImages && <Notice tone="warn">Antigravity CLI cannot take images. Remove them from the prompts or select another agent.</Notice>}
          </Field>

          <h3>Run settings</h3>
          <Field label="Base branch" id="continuous-base" hint="Each patch starts from the selected branch's current commit.">
            <select id="continuous-base" value={baseBranch} onChange={(event) => setBaseBranch((event.currentTarget as HTMLSelectElement).value)} disabled={branches.loading || !branches.data?.length}>
              {(branches.data ?? []).filter((branch) => !branch.remote).map((branch) => <option key={branch.name} value={branch.name}>{branch.name}{branch.current ? " · current" : ""}</option>)}
            </select>
          </Field>
          <div class="continuous-limit-grid">
            <Field label="Maximum changed code lines" id="continuous-size" hint="Added + removed source lines. Config and documentation are excluded.">
              <input id="continuous-size" type="number" min={1} max={100000} step={1} value={maxCodeLines} onInput={(event) => setMaxCodeLines(Math.max(1, Math.min(100000, Number((event.currentTarget as HTMLInputElement).value) || 1)))} />
            </Field>
            <Field label="Maximum open patches" id="continuous-open-patches" hint="The run pauses at this many unresolved patches. Approving or rejecting one lets it continue.">
              <input id="continuous-open-patches" type="number" min={1} max={24} step={1} value={maxActiveItems} onInput={(event) => setMaxActiveItems(Math.max(1, Math.min(24, Number((event.currentTarget as HTMLInputElement).value) || 1)))} />
            </Field>
          </div>
          {activeUsage?.windows.length ? <p class="faint xs">{activeUsage.name} usage was checked {new Date(activeUsage.checkedAt).toLocaleTimeString()}: {activeUsage.windows.map((window) => `${window.label} ${window.usedPercent}% used`).join(" · ")}</p> : null}
          {branches.error && <Notice tone="warn">{branches.error}</Notice>}
          <Button block primary disabled={starting || off || unsupportedImages || !prompts.length || !baseBranch || !!activeTask || !!otherBusy.data || !!branches.error} onClick={() => void start()}>
            {starting ? "Starting…" : activeTask ? "Pause the active run before starting another" : otherBusy.data ? `Agent busy in ${otherBusy.data.mode} mode` : "Start continuous development"}
          </Button>
        </Card>

        <section class="continuous-runs">
          <div class="section-head"><h3>Your patches</h3>{tasks.loading && !tasks.data && <Spinner />}</div>
        {tasks.loading && !tasks.data ? null : tasks.data?.length ? tasks.data.map((task) => <TaskCard key={task.id} task={task} onAction={taskAction} onOpen={openPatch} />) : <Empty icon="branch" title="No continuous runs yet">Create a run to start collecting independent patches for review.</Empty>}
        </section>
      </div>

    </div>
  );
}

function TaskCard({ task, onAction, onOpen }: { task: ContinuousTaskSummary; onAction: (task: ContinuousTaskSummary, action: "pause" | "resume" | "stop" | "delete") => void; onOpen: (task: ContinuousTaskSummary, proposal: ContinuousProposalSummary) => void }) {
  const active = runningState(task.state);
  const openCount = task.proposals.filter((proposal) => ["working", "reworking", "pending", "over-limit", "error"].includes(proposal.state)).length;
  const working = task.state === "running" ? task.proposals.find((proposal) => proposal.state === "working" || proposal.state === "reworking") : undefined;
  return (
    <Card class="continuous-task">
      <div class="continuous-task-head"><div class="continuous-task-title"><b>{task.promptPreview}{task.promptsCount > 1 && <span class="faint xs"> · {task.promptsCount} work prompts</span>}</b><div class="row faint xs"><Badge tone={stateTone(task.state)}>{task.state === "waiting-quota" ? "waiting to retry" : task.state === "waiting-review" ? "waiting for review" : task.state}</Badge><span>{task.iterationsStarted} iterations started</span><span>{openCount}/{task.maxActiveItems} open patches</span><span>Base: {task.baseBranch}</span></div></div>
        <div class="row">{active ? <Button sm onClick={() => onAction(task, "pause")}>Pause</Button> : task.state !== "waiting-review" && task.state !== "stopped" && task.state !== "completed" ? <Button sm onClick={() => onAction(task, "resume")}>Resume</Button> : null}
          {task.state !== "stopped" && task.state !== "completed" && <Button sm danger onClick={() => onAction(task, "stop")}>Stop</Button>}
          {!active && <Button sm ghost onClick={() => onAction(task, "delete")}>Delete</Button>}
        </div>
      </div>
      {task.state === "waiting-quota" && <Notice tone="warn">The provider asked the CLI to retry. Doroko will check again {task.nextCheckAt ? `at ${new Date(task.nextCheckAt).toLocaleString()}` : "soon"} and continue automatically.</Notice>}
      {task.state === "waiting-review" && <Notice tone="warn">The run reached its limit of {task.maxActiveItems} open patches. Approve one into a local branch or reject one to let it continue.</Notice>}
      {task.lastError && task.state !== "waiting-quota" && (() => {
        const hint = runErrorHint(task.lastError!);
        return <Notice tone="danger"><div class="continuous-error-details"><b>Run stopped</b><p>{hint || task.lastError}</p>{hint && <Disclosure title="CLI output"><pre class="continuous-cli-error">{task.lastError}</pre></Disclosure>}</div></Notice>;
      })()}
      {working && <Notice tone="accent"><div class="continuous-work-details"><b>Current work · iteration {working.iteration}</b><span>{working.currentWork || (working.state === "reworking" ? "Applying your review feedback…" : "Starting the selected prompt…")}</span><span class="faint xs">Prompt: {working.promptTitle || task.promptPreview}</span>{working.activity.at(-1) && <span class="faint xs">{working.activity.at(-1)!.title}: {working.activity.at(-1)!.text || working.activity.at(-1)!.output || "In progress"}</span>}</div></Notice>}
      {!task.proposals.length && <p class="faint small">Preparing the first patch…</p>}
      <List>{task.proposals.map((proposal) => <ProposalRow key={proposal.id} proposal={proposal} taskState={task.state} onClick={() => onOpen(task, proposal)} />)}</List>
    </Card>
  );
}

function ProposalRow({ proposal, taskState, onClick }: { proposal: ContinuousProposalSummary; taskState: string; onClick: () => void }) {
  const detail = proposal.currentWork || proposal.activity.at(-1)?.text || proposal.activity.at(-1)?.output;
  const unfinished = proposal.state === "working" || proposal.state === "reworking";
  const displayState = unfinished && taskState === "paused" ? "paused" : unfinished && taskState === "waiting-quota" ? "waiting-quota" : unfinished && taskState === "stopped" ? "stopped" : proposal.state;
  const displayLabel = displayState === "waiting-quota" ? "waiting to retry" : displayState;
  const preview = unfinished ? taskState === "paused" ? "Paused during this iteration" : taskState === "waiting-quota" ? "Provider asked the CLI to retry" : detail || "Agent is working…" : "No files changed";
  return (
    <Item onClick={onClick}>
      <span class="continuous-proposal-copy"><b>#{proposal.iteration} · {proposal.title}</b><span class="faint xs">{proposal.promptTitle ? `Prompt: ${proposal.promptTitle} · ` : ""}{proposal.files.length ? proposal.files.slice(0, 5).join(", ") : preview}</span></span>
      <span class="continuous-proposal-state"><Badge tone={stateTone(displayState)}>{displayLabel}</Badge>{proposal.revision > 0 && <span class="faint xs">{proposal.codeLines} code lines</span>}{proposal.revision > 0 && <span class="faint xs">Explanation{proposal.attachmentsCount ? ` · ${proposal.attachmentsCount} attachment${proposal.attachmentsCount === 1 ? "" : "s"}` : ""}</span>}</span>
    </Item>
  );
}

type PatchDetail = { task: ContinuousTaskSummary; proposal: ContinuousProposal };
type SplitRow = { before?: string; after?: string; oldLine?: number; newLine?: number; hunk?: string; kind: "context" | "change" | "add" | "remove" | "hunk" };
type SplitFile = { path: string; rows: SplitRow[]; added: number; removed: number };

function splitDiff(diff: string, knownFiles: string[]): SplitFile[] {
  const files: SplitFile[] = [];
  let file: SplitFile | null = null, oldLine = 0, newLine = 0, inHunk = false;
  let removed: { text: string; line: number }[] = [], added: { text: string; line: number }[] = [];
  const flushChanges = () => {
    if (!file) return;
    const count = Math.max(removed.length, added.length);
    for (let i = 0; i < count; i++) {
      const before = removed[i], after = added[i];
      const kind = before && after ? "change" : before ? "remove" : "add";
      file.rows.push({ ...(before ? { before: before.text, oldLine: before.line } : {}), ...(after ? { after: after.text, newLine: after.line } : {}), kind });
      if (after) file.added++;
      if (before) file.removed++;
    }
    removed = []; added = [];
  };
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flushChanges();
      const fallback = knownFiles[files.length] ?? "Unknown file";
      file = { path: fallback, rows: [], added: 0, removed: 0 };
      files.push(file); inHunk = false;
      continue;
    }
    if (!file) continue;
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4);
      const target = raw === "/dev/null" ? "" : raw.startsWith("b/") ? raw.slice(2) : raw.replace(/^"|"$/g, "");
      if (target && knownFiles.includes(target)) file.path = target;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { flushChanges(); file.rows.push({ kind: "hunk", hunk: line.slice(3) }); oldLine = Number(hunk[1]); newLine = Number(hunk[2]); inHunk = true; continue; }
    if (!inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("-")) { removed.push({ text: line.slice(1), line: oldLine++ }); continue; }
    if (line.startsWith("+")) { added.push({ text: line.slice(1), line: newLine++ }); continue; }
    flushChanges();
    if (line.startsWith(" ")) file.rows.push({ before: line.slice(1), after: line.slice(1), oldLine: oldLine++, newLine: newLine++, kind: "context" });
    else inHunk = false;
  }
  flushChanges();
  return files;
}

export function ContinuousPatchPage({ devId, wsId, base, route, taskId, proposalId }: { devId: string; wsId: string; base: string[]; route: { q: URLSearchParams }; taskId: string; proposalId: string }) {
  const valid = /^[0-9a-f]{16}$/.test(taskId) && /^[0-9a-f]{16}$/.test(proposalId);
  const detail = useLoad<PatchDetail>(() => valid ? rpc(devId, "continuous.patch", { task: taskId, proposal: proposalId }) : Promise.reject(new Error("This patch link is invalid")),
    [devId, taskId, proposalId], 5000, (event) => event.t === "changed" && event.dev === devId && event.ws === wsId && event.ev === "continuous");
  const selectedFile = route.q.get("file") ?? "";
  const [branch, setBranch] = useState("");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const revision = detail.data?.proposal.revisions.at(-1);
  const proposal = detail.data?.proposal;
  const task = detail.data?.task;
  const reviewable = !!proposal && ["pending", "over-limit", "error"].includes(proposal.state);
  const inlineComments = revision?.reviewComments ?? [];
  const files = revision ? splitDiff(revision.diff, revision.files) : [];
  const activeFile = files.find((file) => file.path === selectedFile) ?? files[0];

  useEffect(() => {
    if (!proposal) return;
    const slug = proposal.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "change";
    setBranch(`agent/iteration-${proposal.iteration}-${slug}`);
    setComment(proposal.comment ?? "");
  }, [proposalId, proposal?.iteration, proposal?.title]);

  const action = async (name: "approve" | "rework" | "reject" | "delete") => {
    if (!proposal || !task) return;
    setBusy(true);
    try {
      if (name === "approve") {
        await rpc(devId, "continuous.approve", { task: task.id, proposal: proposal.id, branch });
        toast(`Created local branch ${branch}`);
      } else if (name === "rework") {
        await rpc(devId, "continuous.rework", { task: task.id, proposal: proposal.id, comment: comment.trim() });
        toast("Patch sent back for rework");
      } else if (name === "reject") {
        await rpc(devId, "continuous.reject", { task: task.id, proposal: proposal.id });
        toast("Patch marked as rejected");
      } else {
        await rpc(devId, "continuous.proposal.delete", { task: task.id, proposal: proposal.id });
        toast("Rejected patch deleted");
      }
      await detail.reload();
    } catch (error) { toast((error as Error).message, true); }
    finally { setBusy(false); }
  };

  const addInlineComment = async (file: string, line: number, side: "before" | "after", text: string) => {
    if (!task || !proposal || !revision) return;
    try {
      await rpc(devId, "continuous.review.comment", { task: task.id, proposal: proposal.id, revision: revision.revision, file, line, side, text });
      toast("Review comment added");
      await detail.reload();
    } catch (error) { toast((error as Error).message, true); throw error; }
  };

  const attachScreenshots = async (input: HTMLInputElement) => {
    const picked = Array.from(input.files ?? []);
    input.value = "";
    if (!task || !proposal || !revision || !picked.length) return;
    if (attachments.length + picked.length > 6) { toast("A patch revision can have up to 6 attachments", true); return; }
    setUploading(true);
    try {
      const preparedImages: Awaited<ReturnType<typeof prepareImage>>[] = [];
      let total = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
      for (const file of picked) {
        const prepared = await prepareImage(file);
        total += prepared.blob.size;
        if (total > 3 * 1024 * 1024) throw new Error("Review attachments for a patch revision are limited to 3 MiB");
        preparedImages.push(prepared);
      }
      for (const prepared of preparedImages) {
        const upload = await uploadImage(devId, prepared.blob);
        await rpc(devId, "continuous.review.attach", { task: task.id, proposal: proposal.id, revision: revision.revision, upload, name: prepared.name });
      }
      toast(`${picked.length} screenshot${picked.length === 1 ? "" : "s"} attached for rework`);
      await detail.reload();
    } catch (error) { toast((error as Error).message, true); }
    finally { setUploading(false); }
  };

  if (detail.loading && !detail.data) return <div class="continuous-patch-page"><Spinner /></div>;
  if (detail.error || !task || !proposal) return <div class="continuous-patch-page"><div class="patch-page-top"><Button sm icon="chevron-left" onClick={() => go(base)}>Back to continuous runs</Button></div><ErrorBox msg={detail.error || "Patch not found"} retry={() => void detail.reload()} /></div>;

  const hasExplanation = !!revision?.explanation && !revision.explanation.startsWith("This saved patch predates attached explanation documents.");
  const attachments = revision?.attachments ?? [];
  const canRework = reviewable && (!!comment.trim() || inlineComments.length > 0);

  return (
    <div class="continuous-patch-page">
      <header class="patch-review-header">
        <div class="patch-page-crumbs"><Button sm ghost icon="chevron-left" onClick={() => go(base)}>All patches</Button><span aria-hidden="true">/</span><span>{task.baseBranch}</span><span aria-hidden="true">/</span><span>Patch #{proposal.iteration}</span></div>
        <div class="patch-page-heading">
          <div class="patch-page-title"><h1 title={proposal.title}>{proposal.title}</h1><div class="patch-page-meta"><Badge tone={stateTone(proposal.state)}>{proposal.state}</Badge><span>{revision ? `${revision.codeLines} / ${task.maxCodeLines} code lines` : "Work in progress"}</span><span>Base <code>{proposal.baseCommit.slice(0, 10)}</code></span></div></div>
          <Button sm onClick={() => void detail.reload()}>Refresh</Button>
        </div>
        <p class="patch-page-prompt">{proposal.promptTitle ? `Prompt: ${proposal.promptTitle}` : task.promptPreview}</p>
      </header>

      {proposal.currentWork && <Notice tone="accent"><div class="continuous-work-details"><b>{proposal.state === "reworking" ? "Reworking this patch" : "Current work"}</b><span>{proposal.currentWork}</span></div></Notice>}
      {task.state === "waiting-quota" && <Notice tone="warn">The provider asked the CLI to retry. Doroko will check again {task.nextCheckAt ? `at ${new Date(task.nextCheckAt).toLocaleString()}` : "soon"} and continue automatically.</Notice>}
      {proposal.error && <Notice tone="warn">{proposal.error}</Notice>}

      {revision && <section class="patch-file-nav" aria-label="Changed files">
        <div class="patch-file-nav-head"><div><h2>Changed files</h2><span>{revision.files.length} file{revision.files.length === 1 ? "" : "s"} · +{files.reduce((n, item) => n + item.added, 0)} −{files.reduce((n, item) => n + item.removed, 0)}</span></div><span class="patch-file-nav-help">Select a file to review its diff</span></div>
        {files.length ? <nav>{files.map((file) => <button type="button" key={file.path} title={file.path} aria-current={activeFile?.path === file.path ? "true" : undefined} class={"patch-file-tab" + (activeFile?.path === file.path ? " selected" : "")} onClick={() => go([...base, "patch", task.id, proposal.id], { file: file.path })}>
          <span class="patch-file-tab-path mono">{file.path}</span><span class="patch-file-counts"><span>+{file.added}</span><span>−{file.removed}</span></span>
        </button>)}</nav> : <p class="faint xs">No text diff is available for this revision.</p>}
      </section>}

      <div class="patch-review-layout">
        <main class="patch-review-main">
          {revision ? <>
            {!revision.withinLimit && <Notice tone="danger">This patch is over the configured {task.maxCodeLines} changed code line limit. Send it for rework to reduce the patch.</Notice>}
            {activeFile ? <ReviewDiffFile key={activeFile.path} file={activeFile} comments={inlineComments.filter((item) => item.file === activeFile.path)} canComment={reviewable} onAdd={addInlineComment} /> : <Empty icon="file" title="No diff available">The agent has not saved changed files for this iteration yet.</Empty>}
            <Card class="patch-explanation"><div class="section-head"><h3>What this patch does</h3><Badge tone={hasExplanation ? "ok" : "neutral"}>{hasExplanation ? "Explanation attached" : "No explanation attached"}</Badge></div><p class="faint small">{revision.summary}</p><Markdown text={revision.explanation || "No explanation was saved for this patch."} /></Card>
            {!!attachments.length && <AttachmentGallery devId={devId} taskId={task.id} proposalId={proposal.id} revision={revision.revision} attachments={attachments} />}
          </> : <Card class="patch-explanation"><b>The agent is preparing this patch.</b><p class="faint small">The diff, explanation and review attachments will appear here as soon as the first revision is ready.</p></Card>}
          {!!proposal.activity.length && <Disclosure title="Agent work history" icon="terminal" meta={<span class="small">{new Set(proposal.activity.map((item) => item.revision)).size} sessions · {proposal.activity.length} events</span>}>
            <RunHistory activity={proposal.activity} open />
          </Disclosure>}
        </main>

        <aside class="patch-review-actions">
          <Card class="patch-review-summary"><div class="patch-review-side-head"><h2>Review</h2><Badge tone={stateTone(proposal.state)}>{proposal.state}</Badge></div>
            {revision && <div class="patch-review-stats"><div><b>{revision.files.length}</b><span>Files</span></div><div><b>{revision.codeLines} / {task.maxCodeLines}</b><span>Code lines</span></div><div><b>{inlineComments.length}</b><span>Line comments</span></div></div>}
            {reviewable && <>
              <Field label="Request changes" hint="Write an overall note, or add comments on lines in the diff.">
                <textarea rows={4} maxLength={4000} value={comment} onInput={(event) => setComment((event.currentTarget as HTMLTextAreaElement).value)} placeholder="What should the agent change?" />
              </Field>
              <Button block primary disabled={busy || uploading || !canRework} onClick={() => void action("rework")}>{busy ? "Sending…" : "Send for rework"}</Button>
              <Button block ghost danger disabled={busy || uploading} onClick={() => void action("reject")}>Reject patch</Button>
            </>}
            {proposal.state === "pending" && revision && <>
              <div class="patch-review-divider" />
              <Field label="Branch name" hint={`Created locally from ${task.baseBranch}; it will not be pushed.`}><input value={branch} maxLength={180} onInput={(event) => setBranch((event.currentTarget as HTMLInputElement).value)} /></Field>
              <Button block disabled={busy || uploading || !revision.withinLimit || !revision.diff || !branch.trim()} onClick={() => void action("approve")}>Approve and create branch</Button>
            </>}
            {proposal.branch && <Notice tone="ok">Approved on local branch <span class="mono">{proposal.branch}</span>.</Notice>}
            {proposal.state === "reworking" && <Notice>Rework is prioritized before new proposals and starts when the agent is available.</Notice>}
            {proposal.state === "rejected" && <Button block danger disabled={busy} onClick={() => void action("delete")}>Delete rejected patch</Button>}
          </Card>
          {reviewable && revision && task.agent === "antigravity" && <Notice tone="warn">This CLI cannot receive image attachments. Use inline comments or general feedback for rework.</Notice>}
          {reviewable && revision && task.agent !== "antigravity" && <Card class="patch-review-upload"><div class="patch-review-side-head"><b>Attach screenshots</b><span class="faint xs">Optional</span></div><p class="faint xs">Add a screenshot of the expected result or a visual issue. The agent receives it with your rework request.</p><label class="btn btn-sm patch-upload-button">{uploading ? "Uploading…" : "Choose images"}<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple disabled={uploading || attachments.length >= 6} onChange={(event) => void attachScreenshots(event.currentTarget)} /></label><span class="faint xs">PNG, JPEG, GIF or WebP · up to 6 files per revision</span></Card>}
        </aside>
      </div>
    </div>
  );
}

function ReviewDiffFile({ file, comments, canComment, onAdd }: { file: SplitFile; comments: PatchReviewComment[]; canComment: boolean; onAdd: (file: string, line: number, side: "before" | "after", text: string) => Promise<void> }) {
  const [anchor, setAnchor] = useState<{ line: number; side: "before" | "after" } | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!anchor || !text.trim()) return;
    setBusy(true);
    try { await onAdd(file.path, anchor.line, anchor.side, text.trim()); setAnchor(null); setText(""); }
    catch { /* The parent reports the device error and leaves this draft available. */ }
    finally { setBusy(false); }
  };
  const lineButton = (line: number | undefined, side: "before" | "after") => line ? <button type="button" disabled={!canComment} aria-label={`Comment on ${file.path} line ${line} ${side}`} title={canComment ? "Add line comment" : "This patch is not accepting comments"} onClick={() => { setAnchor({ line, side }); setText(""); }}>{line}</button> : null;
  const commentRows = (line: number, side: "before" | "after") => comments.filter((item) => item.line === line && item.side === side).map((item) => <tr class="patch-inline-comment" key={item.id}><td colspan={4}><b>{side === "before" ? "Before" : "After"} · {item.file}:{item.line}</b><p>{item.text}</p><time>{new Date(item.createdAt).toLocaleString()}</time></td></tr>);
  const editorRow = (line: number, side: "before" | "after", key: string) => anchor?.line === line && anchor.side === side && <tr class="patch-inline-editor" key={key}><td colspan={4}><textarea aria-label={`Comment on ${file.path} line ${line}`} rows={3} maxLength={2000} value={text} onInput={(event) => setText((event.currentTarget as HTMLTextAreaElement).value)} placeholder={`Comment on line ${line}…`} /><div class="row"><span class="faint xs">{side === "before" ? "Before change" : "After change"}</span><div class="row"><Button sm ghost onClick={() => setAnchor(null)}>Cancel</Button><Button sm primary disabled={busy || !text.trim()} onClick={() => void submit()}>{busy ? "Saving…" : "Add comment"}</Button></div></div></td></tr>;
  const lineRow = (kind: "context" | "add" | "remove" | "change", before: string | undefined, after: string | undefined, oldLine: number | undefined, newLine: number | undefined, key: string) => {
    return <Fragment key={key}>
      <tr class={`patch-diff-line patch-diff-${kind}`}>
        <td class="patch-diff-number">{lineButton(oldLine, "before")}</td>
        <td class={`patch-diff-code patch-diff-before${kind === "remove" || kind === "change" ? " changed" : ""}`}>{before}</td>
        <td class="patch-diff-number">{lineButton(newLine, "after")}</td>
        <td class={`patch-diff-code patch-diff-after${kind === "add" || kind === "change" ? " changed" : ""}`}>{after}</td>
      </tr>
      {oldLine ? commentRows(oldLine, "before") : null}{newLine ? commentRows(newLine, "after") : null}
      {oldLine ? editorRow(oldLine, "before", `${key}-before-editor`) : null}{newLine ? editorRow(newLine, "after", `${key}-after-editor`) : null}
    </Fragment>;
  };
  return <section class="patch-diff-file">
    <div class="patch-diff-toolbar"><div><b class="mono">{file.path}</b><span class="faint xs">Click a line number to add a comment</span></div><span class="patch-file-counts"><span>+{file.added}</span><span>−{file.removed}</span></span></div>
    <div class="patch-diff-scroll"><table class="patch-diff-table" aria-label={`${file.path} before and after diff`}><colgroup><col class="patch-diff-col-number" /><col class="patch-diff-col-code" /><col class="patch-diff-col-number" /><col class="patch-diff-col-code" /></colgroup><thead><tr><th colspan={2}>Before</th><th colspan={2}>After</th></tr></thead><tbody>
      {file.rows.map((row, index) => <Fragment key={`${file.path}-row-${index}`}>
        {row.kind === "hunk" ? <tr class="patch-diff-hunk"><td colspan={4}>{row.hunk}</td></tr> : lineRow(row.kind, row.before, row.after, row.oldLine, row.newLine, `${index}`)}
      </Fragment>)}</tbody></table></div>
  </section>;
}

function RunHistory({ activity, open = false }: { activity: ProposalActivity[]; open?: boolean }) {
  if (!activity.length) return null;
  const attempts = [...new Set(activity.map((item) => item.revision))].sort((a, b) => a - b);
  const latest = attempts.at(-1);
  return <div class="agent-run-history">
    <div class="agent-run-sessions">{attempts.map((attempt) => {
      const events = activity.filter((item) => item.revision === attempt);
      const startedAt = events[0]?.at;
      return <Disclosure key={attempt} icon="terminal" title={`Session ${attempt}`} meta={<span class="small">{events.length} events{startedAt ? ` · ${new Date(startedAt).toLocaleTimeString()}` : ""}</span>} defaultOpen={open && attempt === latest}>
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

function AttachmentGallery({ devId, taskId, proposalId, revision, attachments }: {
  devId: string; taskId: string; proposalId: string; revision: number; attachments: ReviewAttachment[];
}) {
  const [loaded, setLoaded] = useState<Record<string, { mime: string; size: number; data: string }>>({});
  const [loading, setLoading] = useState<string | null>(null);
  const show = async (attachment: ReviewAttachment) => {
    if (loaded[attachment.id]) return;
    setLoading(attachment.id);
    try {
      const data = await rpc<{ mime: string; size: number; data: string }>(devId, "continuous.attachment", { task: taskId, proposal: proposalId, revision, attachment: attachment.id });
      setLoaded((current) => ({ ...current, [attachment.id]: data }));
    } catch (error) { toast((error as Error).message, true); }
    finally { setLoading(null); }
  };
  return <Card class="review-attachments"><div class="section-head"><h3>Images and CLI output</h3><span class="faint xs">{attachments.length} file{attachments.length === 1 ? "" : "s"}</span></div>
    <div class="review-attachment-list">{attachments.map((attachment) => {
      const data = loaded[attachment.id];
      return <article class="card review-attachment" key={attachment.id}><div class="review-attachment-head"><span><b>{attachment.name}</b><small>{attachment.source === "reviewer" ? "Reviewer screenshot" : attachment.kind === "image" ? "Agent image" : "CLI output"} · {(attachment.size / 1024).toFixed(1)} KiB</small></span>
        {!data && <Button sm disabled={loading !== null} onClick={() => void show(attachment)}>{loading === attachment.id ? "Loading…" : "View"}</Button>}</div>
        {data?.mime.startsWith("image/") ? <img class="review-attachment-image" src={`data:${data.mime};base64,${data.data}`} alt={attachment.name} loading="lazy" /> : data && <pre class="review-attachment-text">{new TextDecoder().decode(Uint8Array.from(atob(data.data), (char) => char.charCodeAt(0)))}</pre>}
      </article>;
    })}</div>
  </Card>;
}

export function WorkspaceNotesSheet({ devId, wsId, onClose }: { devId: string; wsId: string; onClose: () => void }) {
  const notes = useLoad<WorkspaceNote[]>(() => rpc(devId, "workspace.notes.list", { ws: wsId }), [devId, wsId], 0,
    (event) => event.t === "changed" && event.dev === devId && event.ws === wsId && event.ev === "notes");
  const [editing, setEditing] = useState<{ id?: string; title: string; content: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!editing?.title.trim() || !editing.content.trim()) return;
    setBusy(true);
    try {
      await rpc(devId, "workspace.notes.save", { ws: wsId, ...editing });
      toast("Workspace note saved"); setEditing(null); void notes.reload();
    } catch (error) { toast((error as Error).message, true); }
    finally { setBusy(false); }
  };
  const remove = async (note: WorkspaceNote) => {
    if (!confirm(`Delete workspace note “${note.title}”?`)) return;
    try { await rpc(devId, "workspace.notes.delete", { ws: wsId, id: note.id }); toast("Workspace note deleted"); void notes.reload(); }
    catch (error) { toast((error as Error).message, true); }
  };

  return (
    <Sheet title="Workspace notes" large scrollable onClose={onClose}>
      <div class="workspace-notes">
        <p class="faint small">These notes are added to prompts for every agent working in this workspace, including chat and continuous development.</p>
        {notes.error ? <ErrorBox msg={notes.error} retry={notes.reload} /> : notes.loading && !notes.data ? <Spinner /> : <div class="workspace-note-list">
          {(notes.data ?? []).map((note) => <Card class="workspace-note" key={note.id}><div><b>{note.title}</b><p class="faint small">{note.content.slice(0, 220)}{note.content.length > 220 ? "…" : ""}</p></div><div class="row"><Button sm onClick={() => setEditing({ id: note.id, title: note.title, content: note.content })}>Edit</Button><Button sm danger onClick={() => void remove(note)}>Delete</Button></div></Card>)}
          {!notes.data?.length && <Empty icon="file" title="No workspace notes">Add durable project context, conventions or constraints for every agent run.</Empty>}
        </div>}
        {editing ? <Card class="workspace-note-editor">
          <Field label="Title"><input maxLength={100} value={editing.title} onInput={(event) => setEditing({ ...editing, title: (event.currentTarget as HTMLInputElement).value })} placeholder="Project conventions" /></Field>
          <Field label="Note" hint="Up to 4,000 characters. Notes are kept on the device and included automatically in agent prompts.">
            <textarea rows={7} maxLength={4000} value={editing.content} onInput={(event) => setEditing({ ...editing, content: (event.currentTarget as HTMLTextAreaElement).value })} placeholder="Prefer small, focused changes…" />
          </Field>
          <div class="row"><Button primary disabled={busy || !editing.title.trim() || !editing.content.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save note"}</Button><Button onClick={() => setEditing(null)}>Cancel</Button></div>
        </Card> : <Button primary onClick={() => setEditing({ title: "", content: "" })}>Add note</Button>}
      </div>
    </Sheet>
  );
}
