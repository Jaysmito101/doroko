import { useEffect, useState } from "preact/hooks";
import type { ContinuousTaskSummary, ContinuousProposalSummary, ContinuousProposal, ProposalActivity, ReviewAttachment, WorkspaceNote } from "../shared/continuous.ts";
import type { AgentUsage } from "../shared/agentusage.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { fileSuggester } from "./chat/file-suggester.ts";
import { Composer, type Outgoing } from "./chat/composer.tsx";
import { uploadImage } from "./chat/images.ts";
import { Markdown } from "./chat/Markdown.tsx";
import { type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { Badge, Button, Card, Disclosure, Empty, ErrorBox, Field, Item, List, Notice, Sheet, Spinner } from "./ui.tsx";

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

export function ContinuousPanel({ devId, wsId, installed }: { devId: string; wsId: string; installed: AgentInfo[] }) {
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
  const [selected, setSelected] = useState<{ task: string; proposal: string } | null>(null);
  const [detail, setDetail] = useState<{ task: ContinuousTaskSummary; proposal: ContinuousProposal } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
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

  useEffect(() => {
    if (!selected) return;
    let closed = false;
    const refresh = async () => {
      try {
        const next = await rpc<{ task: ContinuousTaskSummary; proposal: ContinuousProposal }>(devId, "continuous.patch", selected);
        if (!closed) setDetail(next);
      } catch { /* Keep the last complete review snapshot if a refresh is briefly unavailable. */ }
    };
    const timer = window.setInterval(() => void refresh(), 2500);
    return () => { closed = true; window.clearInterval(timer); };
  }, [devId, selected?.task, selected?.proposal]);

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
    setSelected({ task: task.id, proposal: proposal.id }); setDetail(null); setDetailLoading(true);
    try { setDetail(await rpc<{ task: ContinuousTaskSummary; proposal: ContinuousProposal }>(devId, "continuous.patch", { task: task.id, proposal: proposal.id })); }
    catch (error) { toast((error as Error).message, true); setSelected(null); }
    finally { setDetailLoading(false); }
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

      {selected && <Sheet title={detail ? `Patch #${detail.proposal.iteration} · Review` : "Review patch"} large scrollable onClose={() => setSelected(null)}>
        {detailLoading || !detail ? <Spinner /> : <PatchReview devId={devId} selected={selected} detail={detail} onClose={() => setSelected(null)} onChanged={() => { void tasks.reload(); void otherBusy.reload(); }} />}
      </Sheet>}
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

function PatchReview({ devId, selected, detail, onClose, onChanged }: {
  devId: string; selected: { task: string; proposal: string };
  detail: { task: ContinuousTaskSummary; proposal: ContinuousProposal };
  onClose: () => void; onChanged: () => void;
}) {
  const revision = detail.proposal.revisions.at(-1);
  const proposal = detail.proposal;
  const hasExplanation = !!revision?.explanation && !revision.explanation.startsWith("This saved patch predates attached explanation documents.");
  const [branch, setBranch] = useState("");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const slug = detail.proposal.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "change";
    setBranch(`agent/iteration-${detail.proposal.iteration}-${slug}`);
    setComment(detail.proposal.comment ?? "");
  }, [selected.proposal]);

  const action = async (name: "approve" | "rework" | "reject" | "delete") => {
    setBusy(true);
    try {
      if (name === "approve") {
        await rpc(devId, "continuous.approve", { task: selected.task, proposal: selected.proposal, branch });
        toast(`Created local branch ${branch}`);
      } else if (name === "rework") {
        await rpc(devId, "continuous.rework", { task: selected.task, proposal: selected.proposal, comment });
        toast("Patch sent back for rework");
      } else if (name === "reject") {
        await rpc(devId, "continuous.reject", { task: selected.task, proposal: selected.proposal });
        toast("Patch marked as rejected");
      } else {
        await rpc(devId, "continuous.proposal.delete", { task: selected.task, proposal: selected.proposal });
        toast("Rejected patch deleted");
      }
      onChanged(); onClose();
    } catch (error) { toast((error as Error).message, true); }
    finally { setBusy(false); }
  };

  const overview = <div class="patch-review-overview">
    <h2>{proposal.title}</h2>
    <div class="patch-review-facts">
      <Badge tone={stateTone(proposal.state)}>{proposal.state}</Badge>
      <span>Patch #{proposal.iteration}</span>
      {revision && <span>{revision.codeLines} changed lines · limit {detail.task.maxCodeLines}</span>}
      <span>Base {proposal.baseCommit.slice(0, 10)} · {detail.task.baseBranch}</span>
      {proposal.promptTitle && <span>Prompt: {proposal.promptTitle}</span>}
    </div>
  </div>;

  if (!revision) return (
    <div class="patch-review">
      {overview}
      {proposal.currentWork && <Notice tone="accent"><div class="continuous-work-details"><Badge tone="accent">In progress</Badge><b>{proposal.currentWork}</b></div></Notice>}
      <RunHistory activity={detail.proposal.activity} open />
      {proposal.error ? <Notice tone="warn">{proposal.error}</Notice> : detail.task.state === "waiting-quota" ? <Notice tone="warn">The provider asked the CLI to retry. Doroko will check again and continue automatically.</Notice> : detail.task.state === "paused" ? <p class="faint small">This run is paused. Resume it to continue this patch.</p> : <p class="faint small">The agent is preparing this patch.</p>}
      {proposal.state === "error" && <>
        <Field label="Comment for rework" hint="The agent will retry this iteration from its selected base branch.">
          <textarea rows={3} maxLength={4000} value={comment} onInput={(event) => setComment((event.currentTarget as HTMLTextAreaElement).value)} placeholder="What should change?" />
        </Field>
        <div class="row wrap"><Button disabled={busy || !comment.trim()} onClick={() => void action("rework")}>Send to rework</Button><Button disabled={busy} onClick={() => void action("reject")}>Reject</Button></div>
      </>}
      {proposal.state === "rejected" && <Button sm danger disabled={busy} onClick={() => void action("delete")}>Delete rejected patch</Button>}
    </div>
  );

  return (
    <div class="patch-review">
      {overview}
      {proposal.currentWork && <Notice tone="accent"><div class="continuous-work-details"><Badge tone="accent">Current work</Badge><b>{proposal.currentWork}</b></div></Notice>}
      {detail.task.state === "waiting-quota" && <Notice tone="warn">The provider asked the CLI to retry. Doroko will check again and continue automatically.</Notice>}
      {!revision.withinLimit && <Notice tone="danger">This patch exceeds the configured code size limit. It cannot be approved; send it for rework to reduce the change.</Notice>}
      {proposal.error && <Notice tone="warn">{proposal.error}</Notice>}
      <p class="small">{revision.summary}</p>
      <Card class="patch-explanation"><div class="section-head"><h3>What this patch does</h3><Badge tone={hasExplanation ? "ok" : "neutral"}>{hasExplanation ? "Explanation attached" : "No explanation on this saved patch"}</Badge></div><Markdown text={revision.explanation} /></Card>
      {!!revision.attachments.length && <AttachmentGallery devId={devId} taskId={selected.task} proposalId={selected.proposal} revision={revision.revision} attachments={revision.attachments} />}
      <RunHistory activity={detail.proposal.activity} />
      <Card class="patch-files"><b>Changed files</b><ul>{revision.files.length ? revision.files.map((file) => <li class="mono" key={file}>{file}</li>) : <li class="faint">No file changes</li>}</ul></Card>
      <pre class="agent-patch-diff">{revision.diff || "No file changes were proposed."}</pre>
      {["pending", "over-limit", "error"].includes(detail.proposal.state) && <>
        <Field label="Comment for rework" hint="The next revision starts from the same base and includes this patch plus your feedback.">
          <textarea rows={3} maxLength={4000} value={comment} onInput={(event) => setComment((event.currentTarget as HTMLTextAreaElement).value)} placeholder="What should change?" />
        </Field>
        <div class="row wrap"><Button disabled={busy || !comment.trim()} onClick={() => void action("rework")}>Send to rework</Button><Button disabled={busy} onClick={() => void action("reject")}>Reject</Button></div>
      </>}
      {proposal.state === "pending" && <>
        <Field label="Local branch name" hint={`Created from ${detail.task.baseBranch} at this patch's base commit. The branch is local and is not pushed.`}>
          <input value={branch} maxLength={180} onInput={(event) => setBranch((event.currentTarget as HTMLInputElement).value)} />
        </Field>
        <Button primary disabled={busy || !revision.withinLimit || !revision.diff || !branch.trim() || proposal.state !== "pending"} onClick={() => void action("approve")}>Approve and create branch</Button>
      </>}
      {proposal.branch && <Notice tone="ok">Approved on local branch <span class="mono">{proposal.branch}</span>.</Notice>}
      {proposal.state === "reworking" && <Notice>Rework is prioritized ahead of new proposals and will start when the agent is available.</Notice>}
      {proposal.state === "rejected" && <Button sm danger disabled={busy} onClick={() => void action("delete")}>Delete rejected patch</Button>}
    </div>
  );
}

function RunHistory({ activity, open = false }: { activity: ProposalActivity[]; open?: boolean }) {
  if (!activity.length) return null;
  const attempts = [...new Set(activity.map((item) => item.revision))].sort((a, b) => a - b);
  const latest = attempts.at(-1);
  return <section class="agent-run-history">
    <div class="section-head"><h3>Agent work history</h3><span class="faint xs">{attempts.length} session{attempts.length === 1 ? "" : "s"} · {activity.length} events</span></div>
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
  </section>;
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
      return <article class="card review-attachment" key={attachment.id}><div class="review-attachment-head"><span><b>{attachment.name}</b><small>{attachment.kind === "image" ? "Image" : "Text output"} · {(attachment.size / 1024).toFixed(1)} KiB</small></span>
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
