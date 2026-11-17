import { useEffect, useState } from "preact/hooks";
import type { ContinuousTaskSummary, ContinuousProposalSummary, ContinuousProposal, ContinuousTask, WorkspaceNote } from "../shared/continuous.ts";
import type { AgentUsage } from "../shared/agentusage.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { fileSuggester } from "./chat/file-suggester.ts";
import { Composer, type Outgoing } from "./chat/composer.tsx";
import { uploadImage } from "./chat/images.ts";
import { type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { Badge, Button, Card, Empty, ErrorBox, Field, Notice, Sheet, Spinner } from "./ui.tsx";

type Branch = { name: string; current: boolean; remote: boolean };
const id = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (value) => value.toString(16).padStart(2, "0")).join("");
const runningState = (state: string) => state === "running" || state === "waiting-quota";
const stateTone = (state: string) => state === "running" || state === "pending" ? "accent" : state === "waiting-quota" || state === "waiting-review" || state === "over-limit" || state === "error" ? "warn" : state === "approved" ? "ok" : "neutral";

async function uploadSetup(devId: string, data: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  if (bytes.byteLength > 256 * 1024) throw new Error("The setup is larger than 256 KiB. Shorten the goal or reference prompts.");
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
  const [prompt, setPrompt] = useState("");
  const [references, setReferences] = useState<{ id: string; title: string; text: string; files: string[]; images: { id: string; name: string }[] }[]>([]);
  const [baseBranch, setBaseBranch] = useState("");
  const [maxIterations, setMaxIterations] = useState(24);
  const [maxActiveItems, setMaxActiveItems] = useState(5);
  const [maxCodeLines, setMaxCodeLines] = useState(400);
  const [starting, setStarting] = useState(false);
  const [selected, setSelected] = useState<{ task: string; proposal: string } | null>(null);
  const [detail, setDetail] = useState<{ task: ContinuousTask; proposal: ContinuousProposal } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const off = installed.length > 0 && installed.every((agent) => agent.enabled === false);
  const caps = installed.find((agent) => agent.id === choice.sel);
  const unsupportedImages = choice.sel === "antigravity" && references.some((reference) => reference.images.length > 0);
  const activeTask = tasks.data?.find((task) => runningState(task.state));
  const otherBusy = useLoad<{ mode: string; ws: string } | null>(() => rpc(devId, "agent.status"), [devId], 5000);
  const activeUsage = usage.data?.find((item) => item.id === choice.sel);

  useEffect(() => {
    if (baseBranch || !branches.data) return;
    const current = branches.data.find((branch) => branch.name === status.data?.branch)?.name;
    setBaseBranch(current || branches.data.find((branch) => branch.current && !branch.remote)?.name || branches.data.find((branch) => !branch.remote)?.name || "");
  }, [status.data?.branch, branches.data]);

  const addReference = async (outgoing: Outgoing) => {
    if (references.length >= 24) { toast("A run can use up to 24 reference prompts", true); return false; }
    const imageCount = references.reduce((count, reference) => count + reference.images.length, 0);
    if (imageCount + outgoing.images.length > 6) { toast("A run can use up to six reference images", true); return false; }
    const text = outgoing.text.trim();
    const title = (text.split(/\r?\n/)[0] || "Reference").slice(0, 100);
    const images: { id: string; name: string }[] = [];
    try { for (const image of outgoing.images) images.push({ id: await uploadImage(devId, image.blob), name: image.name }); }
    catch (error) { toast((error as Error).message, true); return false; }
    setReferences((current) => [...current, { id: id(), title, text, files: outgoing.mentions, images }]);
    return true;
  };

  const start = async () => {
    if (!prompt.trim() || !baseBranch || starting) return;
    setStarting(true);
    try {
      const upload = await uploadSetup(devId, { agent: choice.sel, prompt: prompt.trim(), references, baseBranch, maxIterations, maxActiveItems, maxCodeLines, ...choice.options });
      await rpc(devId, "continuous.start", { ws: wsId, upload });
      toast("Continuous development started");
      setPrompt(""); setReferences([]); void tasks.reload();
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
    try { setDetail(await rpc<{ task: ContinuousTask; proposal: ContinuousProposal }>(devId, "continuous.patch", { task: task.id, proposal: proposal.id })); }
    catch (error) { toast((error as Error).message, true); setSelected(null); }
    finally { setDetailLoading(false); }
  };

    if (branches.error && !branches.loading && /not a git repository/i.test(branches.error)) return <div class="pad"><Notice tone="warn">Continuous development needs a Git workspace so each patch can be based on a branch and reviewed safely.</Notice></div>;
  if (tasks.error && /invalid request|unknown method/i.test(tasks.error)) return <div class="pad"><Notice tone="warn">Update the device daemon to use continuous development and workspace notes (<span class="mono">doroko update</span> on the device).</Notice></div>;

  return (
    <div class="continuous-pane">
      <header class="continuous-head">
        <div><h2>Continuous development</h2><p class="faint small">The agent works in disposable worktrees, stores reviewable patches, and never pushes. Only one agent activity can run on this device at a time.</p></div>
        {activeTask && <div class="row"><Badge tone={stateTone(activeTask.state)}>{activeTask.state === "waiting-quota" ? "waiting for quota" : activeTask.state}</Badge>
          {activeTask.state === "running" || activeTask.state === "waiting-quota" ? <Button sm onClick={() => void taskAction(activeTask, "pause")}>Pause</Button> : <Button sm primary onClick={() => void taskAction(activeTask, "resume")}>Resume</Button>}
          {activeTask.state !== "paused" && <Button sm danger onClick={() => void taskAction(activeTask, "stop")}>Stop</Button>}
        </div>}
      </header>

      {otherBusy.data && (otherBusy.data.mode !== "continuous development" || otherBusy.data.ws !== wsId) && <Notice tone="warn">{otherBusy.data.mode === "continuous development" ? "A continuous run is active in another workspace. Open that workspace to pause or stop it." : `Another agent is active in ${otherBusy.data.mode} mode. Pause or stop it before starting continuous development.`}</Notice>}
      {off && <Notice tone="warn">Agent sessions are switched off on this device. Run <span class="mono">doroko agents on</span> on the device to enable them.</Notice>}
      {tasks.error && !/invalid request|unknown method/i.test(tasks.error) && <ErrorBox msg={tasks.error} retry={tasks.reload} />}

      <div class="continuous-columns">
        <Card class="continuous-setup">
          <h3>Set up a run</h3>
          <Field label="Development goal" hint="Describe the areas to explore and the kind of improvements you want. Workspace notes are included automatically.">
            <textarea rows={4} maxLength={8000} value={prompt} onInput={(event) => setPrompt((event.currentTarget as HTMLTextAreaElement).value)} placeholder="Explore the repo and make small improvements to the user experience…" />
          </Field>
          <div class="field">
            <label>Reference prompts <span class="faint">{references.length}/24</span></label>
            <p class="hint">Add ideas, requirements or examples with the rich prompt box. Selected references are chosen at random for each iteration. Use @ to point to workspace files.</p>
            <div class="continuous-refs">
              {references.map((reference) => <div class="continuous-ref" key={reference.id}>
                <div class="continuous-ref-copy"><b>{reference.title}</b><span class="faint xs">{[...reference.files, ...reference.images.map((image) => image.name)].join(", ") || reference.text.slice(0, 140)}</span></div>
                <button type="button" class="btn btn-ghost btn-sm" aria-label={`Remove ${reference.title}`} onClick={() => setReferences((items) => items.filter((item) => item.id !== reference.id))}>Remove</button>
              </div>)}
            </div>
            {references.length < 24 && <Composer id={`continuous-ref-${wsId}`} maxLength={8000} suggestFiles={fileSuggester(devId, wsId)} allowImages={caps?.images !== false} onSend={addReference} placeholder="Add a reference prompt…" tools={<span class="faint xs">Text, @files{caps?.images !== false ? " and images" : ""} · Enter adds a reference</span>} />}
            {unsupportedImages && <Notice tone="warn">Antigravity CLI cannot take reference images. Remove image references or select another agent.</Notice>}
          </div>

          <Field label="Base branch" id="continuous-base" hint="Each patch starts from the selected branch's current commit.">
            <select id="continuous-base" value={baseBranch} onChange={(event) => setBaseBranch((event.currentTarget as HTMLSelectElement).value)} disabled={branches.loading || !branches.data?.length}>
              {(branches.data ?? []).filter((branch) => !branch.remote).map((branch) => <option key={branch.name} value={branch.name}>{branch.name}{branch.current ? " · current" : ""}</option>)}
            </select>
          </Field>
          <div class="continuous-numbers">
            <Field label="Iterations (up to 24)" id="continuous-iterations">
              <input id="continuous-iterations" type="number" min={1} max={24} step={1} value={maxIterations} onInput={(event) => setMaxIterations(Math.max(1, Math.min(24, Number((event.currentTarget as HTMLInputElement).value) || 1)))} />
            </Field>
            <Field label="Maximum changed code lines" id="continuous-size" hint="Added + removed lines across source code. Config and documentation files are excluded.">
              <input id="continuous-size" type="number" min={1} max={100000} step={1} value={maxCodeLines} onInput={(event) => setMaxCodeLines(Math.max(1, Math.min(100000, Number((event.currentTarget as HTMLInputElement).value) || 1)))} />
            </Field>
          </div>
          <Field label="Maximum open patches" id="continuous-open-patches" hint="Pause for your review at this many unresolved patches. Approving or rejecting one resumes the run.">
            <input id="continuous-open-patches" type="number" min={1} max={24} step={1} value={maxActiveItems} onInput={(event) => setMaxActiveItems(Math.max(1, Math.min(24, Number((event.currentTarget as HTMLInputElement).value) || 1)))} />
          </Field>
          <AgentPicker choice={choice} installed={installed} />
          {activeUsage?.windows.length ? <p class="faint xs">{activeUsage.name} usage was checked {new Date(activeUsage.checkedAt).toLocaleTimeString()}: {activeUsage.windows.map((window) => `${window.label} ${window.usedPercent}% used`).join(" · ")}</p> : null}
          {branches.error && <Notice tone="warn">{branches.error}</Notice>}
          <Button block primary disabled={starting || off || unsupportedImages || !prompt.trim() || !baseBranch || !!activeTask || !!otherBusy.data || !!branches.error} onClick={() => void start()}>
            {starting ? "Starting…" : activeTask ? "Pause the active run before starting another" : otherBusy.data ? `Agent busy in ${otherBusy.data.mode} mode` : "Start continuous development"}
          </Button>
        </Card>

        <section class="continuous-runs">
          <div class="section-head"><h3>Your patches</h3>{tasks.loading && !tasks.data && <Spinner />}</div>
        {tasks.loading && !tasks.data ? null : tasks.data?.length ? tasks.data.map((task) => <TaskCard key={task.id} task={task} onAction={taskAction} onOpen={openPatch} />) : <Empty icon="branch" title="No continuous runs yet">Create a run to start collecting independent patches for review.</Empty>}
        </section>
      </div>

      {selected && <Sheet title={detail?.proposal.title ?? "Review patch"} large onClose={() => setSelected(null)}>
        {detailLoading || !detail ? <Spinner /> : <PatchReview devId={devId} selected={selected} detail={detail} onClose={() => setSelected(null)} onChanged={() => { void tasks.reload(); void otherBusy.reload(); }} />}
      </Sheet>}
    </div>
  );
}

function TaskCard({ task, onAction, onOpen }: { task: ContinuousTaskSummary; onAction: (task: ContinuousTaskSummary, action: "pause" | "resume" | "stop" | "delete") => void; onOpen: (task: ContinuousTaskSummary, proposal: ContinuousProposalSummary) => void }) {
  const active = runningState(task.state);
  const openCount = task.proposals.filter((proposal) => ["working", "reworking", "pending", "over-limit", "error"].includes(proposal.state)).length;
  return (
    <Card class="continuous-task">
      <div class="continuous-task-head"><div class="continuous-task-title"><b>{task.promptPreview}</b><div class="row faint xs"><Badge tone={stateTone(task.state)}>{task.state === "waiting-quota" ? "waiting for quota" : task.state === "waiting-review" ? "waiting for review" : task.state}</Badge><span>{task.completedIterations}/{task.maxIterations} iterations</span><span>{openCount}/{task.maxActiveItems} open patches</span><span>Base: {task.baseBranch}</span></div></div>
        <div class="row">{active ? <Button sm onClick={() => onAction(task, "pause")}>Pause</Button> : task.state !== "waiting-review" && task.state !== "stopped" && task.state !== "completed" ? <Button sm onClick={() => onAction(task, "resume")}>Resume</Button> : null}
          {task.state !== "stopped" && task.state !== "completed" && <Button sm danger onClick={() => onAction(task, "stop")}>Stop</Button>}
          {!active && <Button sm ghost onClick={() => onAction(task, "delete")}>Delete</Button>}
        </div>
      </div>
      {task.state === "waiting-quota" && <Notice tone="warn">Quota is exhausted. The device will check again {task.nextCheckAt ? `at ${new Date(task.nextCheckAt).toLocaleString()}` : "after the next usage reset"} and continue automatically.</Notice>}
      {task.state === "waiting-review" && <Notice tone="warn">The run reached its limit of {task.maxActiveItems} open patches. Approve one into a local branch or reject one to let it continue.</Notice>}
      {task.lastError && task.state !== "waiting-quota" && <p class="continuous-error">{task.lastError}</p>}
      {!task.proposals.length && <p class="faint small">Preparing the first patch…</p>}
      <div class="continuous-proposals">{task.proposals.map((proposal) => <ProposalRow key={proposal.id} proposal={proposal} onClick={() => onOpen(task, proposal)} />)}</div>
    </Card>
  );
}

function ProposalRow({ proposal, onClick }: { proposal: ContinuousProposalSummary; onClick: () => void }) {
  return (
    <button type="button" class="continuous-proposal" onClick={onClick}>
      <span class="continuous-proposal-copy"><b>#{proposal.iteration} · {proposal.title}</b><span class="faint xs">{proposal.reference ? `Reference: ${proposal.reference} · ` : ""}{proposal.files.length ? proposal.files.slice(0, 5).join(", ") : proposal.state === "working" ? "Agent is working…" : "No files changed"}</span></span>
      <span class="continuous-proposal-state"><Badge tone={stateTone(proposal.state)}>{proposal.state}</Badge>{proposal.revision > 0 && <span class="faint xs">{proposal.codeLines} code lines</span>}</span>
    </button>
  );
}

function PatchReview({ devId, selected, detail, onClose, onChanged }: {
  devId: string; selected: { task: string; proposal: string };
  detail: { task: ContinuousTask; proposal: ContinuousProposal };
  onClose: () => void; onChanged: () => void;
}) {
  const revision = detail.proposal.revisions.at(-1);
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

  if (!revision) return (
    <div class="patch-review">
      <div class="row"><Badge tone={stateTone(detail.proposal.state)}>{detail.proposal.state}</Badge><span class="faint small">Iteration {detail.proposal.iteration}</span></div>
      {detail.proposal.error ? <Notice tone="warn">{detail.proposal.error}</Notice> : <p class="faint small">The agent is still preparing this iteration.</p>}
      {detail.proposal.state === "error" && <>
        <Field label="Comment for rework" hint="The agent will retry this iteration from its selected base branch.">
          <textarea rows={3} maxLength={4000} value={comment} onInput={(event) => setComment((event.currentTarget as HTMLTextAreaElement).value)} placeholder="What should change?" />
        </Field>
        <div class="row wrap"><Button disabled={busy || !comment.trim()} onClick={() => void action("rework")}>Send to rework</Button><Button disabled={busy} onClick={() => void action("reject")}>Reject</Button></div>
      </>}
      {detail.proposal.state === "rejected" && <Button sm danger disabled={busy} onClick={() => void action("delete")}>Delete rejected patch</Button>}
    </div>
  );

  return (
    <div class="patch-review">
      <div class="row wrap"><Badge tone={stateTone(detail.proposal.state)}>{detail.proposal.state}</Badge><span class="faint small">Iteration {detail.proposal.iteration} · {revision.codeLines} changed code lines, limit {detail.task.maxCodeLines} · base {detail.proposal.baseCommit.slice(0, 10)}</span></div>
      {detail.proposal.reference && <p class="faint small">Selected reference: {detail.proposal.reference}</p>}
      {!revision.withinLimit && <Notice tone="danger">This patch exceeds the configured code size limit. It cannot be approved; send it for rework to reduce the change.</Notice>}
      {detail.proposal.error && <Notice tone="warn">{detail.proposal.error}</Notice>}
      <p class="small">{revision.summary}</p>
      <div class="patch-files"><b>Changed files</b><ul>{revision.files.length ? revision.files.map((file) => <li class="mono" key={file}>{file}</li>) : <li class="faint">No file changes</li>}</ul></div>
      <pre class="agent-patch-diff">{revision.diff || "No file changes were proposed."}</pre>
      {["pending", "over-limit", "error"].includes(detail.proposal.state) && <>
        <Field label="Comment for rework" hint="The next revision starts from the same base and includes this patch plus your feedback.">
          <textarea rows={3} maxLength={4000} value={comment} onInput={(event) => setComment((event.currentTarget as HTMLTextAreaElement).value)} placeholder="What should change?" />
        </Field>
        <div class="row wrap"><Button disabled={busy || !comment.trim()} onClick={() => void action("rework")}>Send to rework</Button><Button disabled={busy} onClick={() => void action("reject")}>Reject</Button></div>
      </>}
      {detail.proposal.state === "pending" && <>
        <Field label="Local branch name" hint={`Created from ${detail.task.baseBranch} at this patch's base commit. The branch is local and is not pushed.`}>
          <input value={branch} maxLength={180} onInput={(event) => setBranch((event.currentTarget as HTMLInputElement).value)} />
        </Field>
        <Button primary disabled={busy || !revision.withinLimit || !revision.diff || !branch.trim() || detail.proposal.state !== "pending"} onClick={() => void action("approve")}>Approve and create branch</Button>
      </>}
      {detail.proposal.branch && <Notice tone="ok">Approved on local branch <span class="mono">{detail.proposal.branch}</span>.</Notice>}
      {detail.proposal.state === "reworking" && <Notice>Rework is queued and will run with the selected agent.</Notice>}
      {detail.proposal.state === "rejected" && <Button sm danger disabled={busy} onClick={() => void action("delete")}>Delete rejected patch</Button>}
    </div>
  );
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
    <Sheet title="Workspace notes" large onClose={onClose}>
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
