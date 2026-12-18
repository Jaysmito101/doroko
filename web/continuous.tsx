import { useEffect, useState } from "preact/hooks";
import type { ContinuousProposalSummary, ContinuousTaskSummary, WorkspaceNote } from "../shared/continuous.ts";
import type { AgentUsage } from "../shared/agentusage.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { fileSuggester } from "./chat/file-suggester.ts";
import { Composer, type Outgoing } from "./chat/composer.tsx";
import { uploadImage } from "./chat/images.ts";
import { type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { Icon } from "./icons.tsx";
import { href } from "./router.ts";
import { Badge, Button, Card, Disclosure, Empty, ErrorBox, Field, Notice, Select, Sheet, Spinner } from "./ui.tsx";

type Branch = { name: string; current: boolean; remote: boolean };
type PromptDraft = { id: string; title: string; text: string; files: string[]; images: { id: string; name: string }[] };
const id = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (value) => value.toString(16).padStart(2, "0")).join("");
const runningState = (state: string) => state === "running" || state === "waiting-quota";
const NEEDS_REVIEW = ["pending", "over-limit", "error"];
const stateTone = (state: string) => state === "running" || state === "pending" || state === "working" || state === "reworking" ? "accent" : state === "approved" ? "ok" : state === "rejected" || state === "paused" || state === "stopped" || state === "completed" ? "neutral" : "warn";
const runLabel = (state: string) => ({ running: "Running", "waiting-quota": "Waiting to retry", "waiting-review": "Waiting for review", paused: "Paused", stopped: "Stopped", completed: "Completed", error: "Error" } as Record<string, string>)[state] ?? state;
const patchLabel = (state: string) => ({ pending: "Ready for review", working: "Working", reworking: "Reworking", approved: "Approved", rejected: "Rejected", "over-limit": "Over the size limit", error: "Needs attention", paused: "Paused", "waiting-quota": "Waiting to retry", stopped: "Stopped" } as Record<string, string>)[state] ?? state;
const runErrorHint = (error: string) => /--ask-for-approval/.test(error)
  ? "The device daemon sent a Codex option this CLI does not accept. Update Doroko on the device, then resume this run."
  : /\.cmd\/.bat shim|\.cmd or \.bat/i.test(error)
    ? "This Windows install resolved to a command shim. The updated daemon prefers the native .exe when it is available; update the daemon and resume this run."
    : /native Windows executable was not found/i.test(error)
      ? "Doroko could not find a native Windows executable for this CLI. Install its .exe or add its folder to PATH, then resume this run."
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

type TaskAction = "pause" | "resume" | "stop" | "delete";

// ---------------------------------------------------------------- the page
export function ContinuousPanel({ devId, wsId, installed, base }: { devId: string; wsId: string; installed: AgentInfo[]; base: string[] }) {
  const tasks = useLoad<ContinuousTaskSummary[]>(() => rpc(devId, "continuous.list", { ws: wsId }), [devId, wsId], 4000,
    (event) => event.t === "changed" && event.dev === devId && event.ws === wsId && event.ev === "continuous");
  const otherBusy = useLoad<{ mode: string; ws: string } | null>(() => rpc(devId, "agent.status", { ws: wsId }), [devId, wsId], 5000);
  const [setupOpen, setSetupOpen] = useState<boolean | null>(null); // null: decide from whether there are runs yet
  const off = installed.length > 0 && installed.every((agent) => agent.enabled === false);
  const activeTask = tasks.data?.find((task) => runningState(task.state));
  const setupVisible = setupOpen ?? (tasks.data !== null && tasks.data.length === 0);
  const queue = (tasks.data ?? []).flatMap((task) => task.proposals.filter((p) => NEEDS_REVIEW.includes(p.state)).map((p) => ({ task, proposal: p })));

  const taskAction = async (task: ContinuousTaskSummary, action: TaskAction) => {
    if (action === "delete" && !confirm("Delete this run and all of its patches from the device?")) return;
    try {
      await rpc(devId, `continuous.${action}`, { task: task.id });
      if (action === "delete") toast("Run deleted");
      void tasks.reload(); void otherBusy.reload();
    } catch (error) { toast((error as Error).message, true); }
  };

  if (tasks.error && /invalid request|unknown method/i.test(tasks.error)) return <div class="pad"><Notice tone="warn">Update the device daemon to use continuous development and workspace notes (<span class="mono">doroko update</span> on the device).</Notice></div>;

  const busyElsewhere = otherBusy.data && (otherBusy.data.mode !== "continuous development" || otherBusy.data.ws !== wsId) ? otherBusy.data : null;
  const blocked = off ? "Agent sessions are switched off on this device. Run `doroko agents on` there to enable them."
    : activeTask ? "A run is already going. Pause or stop it before starting another."
    : otherBusy.data ? `The agent is busy in ${otherBusy.data.mode} mode.` : "";

  return (
    <div class="cx">
      <header class="cx-head">
        <div class="cx-head-text">
          <h2>Continuous development</h2>
          <p class="faint small">An agent works through your prompts on its own, one isolated patch at a time. You read each patch here and approve it, ask for changes, or reject it.</p>
        </div>
        <Button primary icon={setupVisible ? "x" : "plus"} onClick={() => setSetupOpen(!setupVisible)}>{setupVisible ? "Close" : "New run"}</Button>
      </header>

      {busyElsewhere && <Notice tone="warn">{busyElsewhere.mode === "continuous development" ? "A run is active in another workspace. Open that workspace to pause or stop it." : `Another agent is active in ${busyElsewhere.mode} mode. Pause or stop it before starting a run.`}</Notice>}
      {off && <Notice tone="warn">Agent sessions are switched off on this device. Run <span class="mono">doroko agents on</span> on the device to enable them.</Notice>}
      {tasks.error && <ErrorBox msg={tasks.error} retry={tasks.reload} />}

      {setupVisible && <SetupForm devId={devId} wsId={wsId} installed={installed} blocked={blocked} onStarted={() => { setSetupOpen(false); void tasks.reload(); void otherBusy.reload(); }} />}

      {queue.length > 0 && <section class="cx-section" aria-label="Patches ready for review">
        <h3 class="cx-h">Ready for your review <span class="cx-count">{queue.length}</span></h3>
        <ul class="cx-patches">{queue.map(({ task, proposal }) => <li key={proposal.id}><PatchRow base={base} task={task} proposal={proposal} showRun={(tasks.data?.length ?? 0) > 1} /></li>)}</ul>
      </section>}

      <section class="cx-section" aria-label="Runs">
        <h3 class="cx-h">Runs {tasks.loading && !tasks.data && <Spinner />}</h3>
        {tasks.data?.length
          ? tasks.data.map((task) => <RunCard key={task.id} base={base} task={task} onAction={taskAction} />)
          : tasks.data && !setupVisible ? <Empty icon="branch" title="No runs yet">Start a run and patches will collect here for review.</Empty> : null}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- creating a run
function SetupForm({ devId, wsId, installed, blocked, onStarted }: { devId: string; wsId: string; installed: AgentInfo[]; blocked: string; onStarted: () => void }) {
  const choice = useAgentChoice(devId, installed);
  const branches = useLoad<Branch[]>(() => rpc(devId, "git.branches", { ws: wsId }), [devId, wsId]);
  const status = useLoad<{ branch: string }>(() => rpc(devId, "git.status", { ws: wsId }), [devId, wsId]);
  const usage = useLoad<AgentUsage[]>(() => rpc(devId, "agents.usage"), [devId], 60_000);
  const [prompts, setPrompts] = useState<PromptDraft[]>([]);
  const [baseBranch, setBaseBranch] = useState("");
  const [maxActiveItems, setMaxActiveItems] = useState(5);
  const [maxCodeLines, setMaxCodeLines] = useState(400);
  const [starting, setStarting] = useState(false);
  const caps = installed.find((agent) => agent.id === choice.sel);
  const unsupportedImages = choice.sel === "antigravity" && prompts.some((prompt) => prompt.images.length > 0);
  const activeUsage = usage.data?.find((item) => item.id === choice.sel);
  const noGit = !!branches.error && !branches.loading && /not a git repository/i.test(branches.error);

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
      setPrompts([]); onStarted();
    } catch (error) { toast((error as Error).message, true); }
    finally { setStarting(false); }
  };

  if (noGit) return <Notice tone="warn">Continuous development needs a Git workspace, so each patch can start from a branch and be reviewed safely.</Notice>;
  const why = blocked || (unsupportedImages ? "Antigravity CLI cannot take images. Remove them from the prompts or choose another agent." : !prompts.length ? "Add at least one work prompt." : !baseBranch ? "Choose a base branch." : "");
  const agentName = installed.find((a) => a.id === choice.sel)?.name ?? choice.sel;

  return (
    <Card class="cx-setup">
      <ol class="cx-steps">
        <li>
          <div class="cx-step-head"><span class="cx-step-n">1</span><div><h3>What should it work on?</h3><p class="faint small">Add instructions, ideas, questions, <span class="mono">@files</span> or screenshots. Each round, the agent picks one at random and makes one patch.</p></div></div>
          <ul class="cx-prompts" aria-label="Work prompts">
            {prompts.map((prompt) => (
              <li key={prompt.id} class="cx-prompt">
                <div class="cx-prompt-body">
                  <b>{prompt.title}</b>
                  {prompt.text && prompt.text !== prompt.title && <span class="cx-prompt-text">{prompt.text}</span>}
                  {(prompt.files.length > 0 || prompt.images.length > 0) && <span class="cx-prompt-refs">{prompt.files.map((f) => <span class="chip mono" key={f}>@{f}</span>)}{prompt.images.map((im) => <span class="chip" key={im.id}><Icon name="image" size={12} />{im.name}</span>)}</span>}
                </div>
                <button type="button" class="btn btn-ghost btn-icon" aria-label={`Remove “${prompt.title}”`} onClick={() => setPrompts((items) => items.filter((item) => item.id !== prompt.id))}><Icon name="x" size={16} /></button>
              </li>
            ))}
            {!prompts.length && <li class="cx-prompt-empty">Nothing added yet. Type below and press Enter.</li>}
          </ul>
          {prompts.length < 24 && <Composer id={`continuous-prompt-${wsId}`} maxLength={8000} suggestFiles={fileSuggester(devId, wsId)} allowImages={caps?.images !== false} onSend={addPrompt}
            placeholder="e.g. Find and fix one small bug, or: add tests for the git helpers" tools={<span class="faint xs">{prompts.length}/24 · Enter adds it</span>} />}
          {unsupportedImages && <Notice tone="warn">Antigravity CLI cannot take images. Remove them from the prompts or choose another agent.</Notice>}
        </li>

        <li>
          <div class="cx-step-head"><span class="cx-step-n">2</span><div><h3>Who does the work?</h3><p class="faint small">Runs with full permissions of that CLI, in a separate copy of the repository, so your working folder is never touched.</p></div></div>
          <AgentPicker choice={choice} installed={installed} />
          {activeUsage?.windows.length ? <p class="faint xs">{activeUsage.name} usage ({new Date(activeUsage.checkedAt).toLocaleTimeString()}): {activeUsage.windows.map((w) => `${w.label} ${w.usedPercent}% used`).join(" · ")}</p> : null}
        </li>

        <li>
          <div class="cx-step-head"><span class="cx-step-n">3</span><div><h3>Limits</h3><p class="faint small">{baseBranch ? <>Patches start from <b>{baseBranch}</b>, change up to <b>{maxCodeLines}</b> code lines each, and the run pauses at <b>{maxActiveItems}</b> unreviewed patches.</> : "Loading branches…"}</p></div></div>
          <Disclosure title="Change the limits" icon="settings" flat>
            <div class="cx-limits">
              <Field label="Base branch" id="continuous-base">
                <Select id="continuous-base" value={baseBranch} onChange={setBaseBranch} disabled={branches.loading} empty={branches.loading ? "Loading branches…" : "No local branches"} searchPlaceholder="Find a branch…"
                  options={(branches.data ?? []).filter((branch) => !branch.remote).map((branch) => ({ value: branch.name, label: branch.name, hint: branch.current ? "current" : undefined }))} />
              </Field>
              <Field label="Most code lines per patch" id="continuous-size" hint="Added plus removed source lines. Config and docs are not counted.">
                <input id="continuous-size" type="number" inputMode="numeric" min={1} max={100000} step={1} value={maxCodeLines} onInput={(event) => setMaxCodeLines(Math.max(1, Math.min(100000, Number((event.currentTarget as HTMLInputElement).value) || 1)))} />
              </Field>
              <Field label="Most unreviewed patches" id="continuous-open" hint="At this many the run waits until you approve or reject one.">
                <input id="continuous-open" type="number" inputMode="numeric" min={1} max={24} step={1} value={maxActiveItems} onInput={(event) => setMaxActiveItems(Math.max(1, Math.min(24, Number((event.currentTarget as HTMLInputElement).value) || 1)))} />
              </Field>
            </div>
          </Disclosure>
        </li>
      </ol>

      <div class="cx-start">
        {why && <p class="cx-why small">{why}</p>}
        <Button block primary disabled={starting || !!why} onClick={() => void start()}>{starting ? "Starting…" : `Start with ${agentName}`}</Button>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the runs and their patches
function RunCard({ task, base, onAction }: { task: ContinuousTaskSummary; base: string[]; onAction: (task: ContinuousTaskSummary, action: TaskAction) => void }) {
  const active = runningState(task.state);
  const open = task.proposals.filter((p) => ["working", "reworking", "pending", "over-limit", "error"].includes(p.state));
  const finished = task.proposals.filter((p) => p.state === "approved" || p.state === "rejected");
  const working = task.state === "running" ? task.proposals.find((p) => p.state === "working" || p.state === "reworking") : undefined;
  const live = working && (working.currentWork || working.activity.at(-1)?.text || working.activity.at(-1)?.output);
  // a message on a run that is still going (retrying after a hiccup) or only paused is not a failure: say so in its own words
  const retrying = task.state === "running" && task.lastError ? task.lastError : "";
  const pausedWhy = task.state === "paused" && task.lastError ? task.lastError : "";
  const error = task.lastError && !["waiting-quota", "running", "paused"].includes(task.state) ? task.lastError : "";
  const hint = error ? runErrorHint(error) : "";
  const shown = [...open].sort((a, b) => Number(NEEDS_REVIEW.includes(b.state)) - Number(NEEDS_REVIEW.includes(a.state)) || b.iteration - a.iteration);
  return (
    <article class={"cx-run" + (active ? " live" : "")}>
      <header class="cx-run-head">
        <div class="cx-run-title">
          <b>{task.promptPreview}</b>
          {task.promptsCount > 1 && <span class="faint xs"> and {task.promptsCount - 1} more prompt{task.promptsCount === 2 ? "" : "s"}</span>}
        </div>
        <div class="cx-run-meta"><Badge tone={stateTone(task.state)}>{runLabel(task.state)}</Badge><span>{task.iterationsStarted} started</span><span>{open.length} of {task.maxActiveItems} open</span><span>from <code>{task.baseBranch}</code></span></div>
        <div class="cx-run-actions">
          {active ? <Button sm onClick={() => onAction(task, "pause")}>Pause</Button>
            : !["waiting-review", "stopped", "completed"].includes(task.state) ? <Button sm primary onClick={() => onAction(task, "resume")}>Resume</Button> : null}
          {task.state !== "stopped" && task.state !== "completed" && <Button sm danger onClick={() => onAction(task, "stop")}>Stop</Button>}
          {!active && <Button sm ghost onClick={() => onAction(task, "delete")}>Delete</Button>}
        </div>
      </header>

      {task.state === "running" && <div class="cx-meter" role="img" aria-label={`${open.length} of ${task.maxActiveItems} patches open`}><i style={{ width: `${Math.min(100, (open.length / task.maxActiveItems) * 100)}%` }} /></div>}
      {live && !retrying && <div class="cx-live" role="status"><i class="cx-pulse" aria-hidden="true" /><span><b>Iteration {working!.iteration}</b> · {live}</span></div>}
      {task.state === "waiting-quota" && <Notice tone="warn">The provider asked the CLI to retry. Doroko will check again {task.nextCheckAt ? `at ${new Date(task.nextCheckAt).toLocaleString()}` : "soon"} and carry on by itself.</Notice>}
      {task.state === "waiting-review" && <Notice tone="warn">This run has {task.maxActiveItems} patches waiting. Approve or reject one and it carries on.</Notice>}
      {retrying && <Notice tone="warn"><b>Retrying after a temporary failure.</b> {retrying}</Notice>}
      {pausedWhy && <Notice tone="warn"><b>Paused.</b> {pausedWhy}</Notice>}
      {error && <Notice tone="danger"><div class="cx-error"><b>The run stopped</b><p>{hint || error}</p>{hint && <Disclosure title="CLI output" flat><pre class="cx-cli">{error}</pre></Disclosure>}</div></Notice>}

      {!task.proposals.length && <p class="faint small cx-pad">Preparing the first patch…</p>}
      {shown.length > 0 && <ul class="cx-patches">{shown.map((p) => <li key={p.id}><PatchRow base={base} task={task} proposal={p} /></li>)}</ul>}
      {finished.length > 0 && <Disclosure title={`Finished · ${finished.length}`} icon="check" flat>
        <ul class="cx-patches">{[...finished].sort((a, b) => b.iteration - a.iteration).map((p) => <li key={p.id}><PatchRow base={base} task={task} proposal={p} /></li>)}</ul>
      </Disclosure>}
    </article>
  );
}

/** One patch in a list: named for what it does, with where it stands and how big it is. The prompt it came from is the small print. */
function PatchRow({ base, task, proposal, showRun }: { base: string[]; task: ContinuousTaskSummary; proposal: ContinuousProposalSummary; showRun?: boolean }) {
  const unfinished = proposal.state === "working" || proposal.state === "reworking";
  const state = unfinished && ["paused", "waiting-quota", "stopped"].includes(task.state) ? task.state : proposal.state;
  const detail = unfinished ? (proposal.currentWork || proposal.activity.at(-1)?.text || proposal.activity.at(-1)?.output || "The agent is working on it…") : "";
  const from = proposal.promptTitle && proposal.promptTitle !== proposal.title ? proposal.promptTitle : "";
  return (
    <a class={"cx-patch s-" + state} href={href([...base, "patch", task.id, proposal.id])}>
      <span class="cx-patch-main">
        <b class="cx-patch-title">{unfinished && !proposal.revision ? (from || proposal.title) : proposal.title}</b>
        <span class="cx-patch-line">
          <Badge tone={stateTone(state)}>{patchLabel(state)}</Badge>
          {proposal.revision > 0 && <span>{proposal.files.length} file{proposal.files.length === 1 ? "" : "s"} · {proposal.codeLines} lines</span>}
          {proposal.attachmentsCount > 0 && <span><Icon name="image" size={12} /> {proposal.attachmentsCount}</span>}
          <span class="faint">#{proposal.iteration}</span>
        </span>
        {detail && <span class="cx-patch-live">{detail}</span>}
        {proposal.files.length > 0 && <span class="cx-patch-files mono">{proposal.files.slice(0, 3).map((f) => f.split("/").pop()).join(", ")}{proposal.files.length > 3 ? ` +${proposal.files.length - 3}` : ""}</span>}
        {(from || showRun) && <span class="cx-patch-from"><span class="faint">From the prompt</span> {from || task.promptPreview}</span>}
      </span>
      <Icon name="chevron-right" size={18} class="faint cx-patch-go" />
    </a>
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
