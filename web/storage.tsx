// Workspace storage: what Doroko's worktrees and the repository take on the device, and tools to free that space safely.
import { useState } from "preact/hooks";
import { rpc, toast, useLoad } from "./api.ts";
import { href } from "./router.ts";
import { diskSize, share, worktreeVerdict } from "./storagemodel.ts";
import { Badge, Button, ErrorBox, IconButton, Notice, Sheet, Spinner } from "./ui.tsx";

type FolderUsage = { bytes: number; files: number; complete: boolean };
type Worktree = {
  task: string; token: string; path: string; title: string; purpose: string; promptTitle?: string;
  run?: { id: string; agent: string; state: string }; patch?: { id: string; iteration: number; state: string };
  canDelete: boolean; deleteBlockReason?: string; bytes: number; files: number; complete: boolean;
};
type WorkspaceStorage = { workspace: FolderUsage & { path: string }; worktrees: Worktree[]; totalBytes: number; complete: boolean };
type GitResult = { action: "prune" | "gc"; before: number; after: number; pruned?: number };

const measured = (bytes: number, complete: boolean) => `${complete ? "" : "≥ "}${diskSize(bytes)}`;
const keyOf = (t: Worktree) => `${t.task}/${t.token}`;
const outdated = (message: string) => /invalid request|unknown method/i.test(message);

export function WorkspaceStoragePanel({ devId, wsId }: { devId: string; wsId: string }) {
  const usage = useLoad<WorkspaceStorage>(() => rpc(devId, "workspace.storage", { ws: wsId }), [devId, wsId]);
  const [deleting, setDeleting] = useState("");
  const [cleanup, setCleanup] = useState(false);
  const [gitBusy, setGitBusy] = useState<"" | "prune" | "gc">("");
  const [gitResult, setGitResult] = useState<GitResult | null>(null);
  const data = usage.data;
  const trees = [...(data?.worktrees ?? [])].sort((a, b) => b.bytes - a.bytes);
  const freeable = trees.filter((t) => worktreeVerdict(t).free);
  const freeBytes = freeable.reduce((n, t) => n + t.bytes, 0);
  const treeBytes = trees.reduce((n, t) => n + t.bytes, 0);
  const busyBytes = treeBytes - freeBytes;

  const removeOne = async (tree: Worktree) => {
    if (!confirm(`Delete the worktree “${tree.title || tree.token}” and free ${diskSize(tree.bytes)}? ${worktreeVerdict(tree).why}`)) return;
    setDeleting(keyOf(tree));
    try {
      await rpc(devId, "workspace.worktree.delete", { ws: wsId, task: tree.task, token: tree.token });
      toast(`Freed ${diskSize(tree.bytes)}`);
      await usage.reload();
    } catch (error) { toast((error as Error).message, true); }
    finally { setDeleting(""); }
  };

  const maintain = async (action: "prune" | "gc") => {
    if (action === "gc" && !confirm("Compact this repository's Git data? It can take a few minutes on a large repository. Git keeps anything changed recently, so nothing you could still recover is removed.")) return;
    setGitBusy(action);
    try {
      const r = await rpc<Omit<GitResult, "action">>(devId, "workspace.git.maintain", { ws: wsId, action });
      setGitResult({ action, ...r });
      const freed = r.before - r.after;
      toast(action === "prune" ? (r.pruned ? `Removed ${r.pruned} stale worktree record${r.pruned === 1 ? "" : "s"}` : "No stale worktree records") : freed > 0 ? `Git data compacted: freed ${diskSize(freed)}` : "Git data was already compact");
      await usage.reload();
    } catch (error) { toast(outdated((error as Error).message) ? "Update Doroko on the device to use Git clean-up." : (error as Error).message, true); }
    finally { setGitBusy(""); }
  };

  return <div class="stg">
    {usage.loading && !data && <Spinner />}
    {usage.error && (outdated(usage.error)
      ? <Notice tone="warn">Update Doroko on the device to view workspace storage and manage worktrees.</Notice>
      : <ErrorBox msg={usage.error} retry={usage.reload} />)}
    {data && <>
      <div class="stg-summary">
        <div class="stg-total">
          <b>{measured(data.totalBytes, data.complete)}</b>
          <span class="faint xs">on the device</span>
          <IconButton icon="refresh" label="Measure again" class="stg-refresh" disabled={usage.loading} onClick={() => void usage.reload()} />
        </div>
        <div class="stg-bar" role="img" aria-label={`Workspace ${diskSize(data.workspace.bytes)}, worktrees in use ${diskSize(busyBytes)}, can be freed ${diskSize(freeBytes)}`}>
          <i class="stg-seg-ws" style={{ width: share(data.workspace.bytes, data.totalBytes) }} />
          <i class="stg-seg-busy" style={{ width: share(busyBytes, data.totalBytes) }} />
          <i class="stg-seg-free" style={{ width: share(freeBytes, data.totalBytes) }} />
        </div>
        <ul class="stg-legend">
          <li><span class="stg-key stg-seg-ws" />Workspace folder <b>{measured(data.workspace.bytes, data.workspace.complete)}</b></li>
          {busyBytes > 0 && <li><span class="stg-key stg-seg-busy" />Worktrees in use <b>{diskSize(busyBytes)}</b></li>}
          <li><span class="stg-key stg-seg-free" />Can be freed <b>{diskSize(freeBytes)}</b></li>
        </ul>
      </div>

      {freeable.length > 0
        ? <Notice tone="accent" action={<Button sm primary disabled={!!deleting} onClick={() => setCleanup(true)}>Free up {diskSize(freeBytes)}</Button>}>
            <b>{freeable.length} worktree{freeable.length === 1 ? " isn't" : "s aren't"} in use.</b> Their patches and history are saved, so deleting them loses nothing.
          </Notice>
        : trees.length > 0 ? <p class="faint small stg-note">Every worktree is in use right now. Pause or stop the run to free its space.</p> : null}

      {trees.length > 0 && <div class="stg-list">
        <div class="stg-list-head eyebrow">Doroko worktrees · {trees.length}</div>
        {trees.map((tree) => {
          const v = worktreeVerdict(tree);
          return <div class="stg-row" key={keyOf(tree)}>
            <span class={"stg-key " + (v.free ? "stg-seg-free" : "stg-seg-busy")} aria-hidden="true" />
            <div class="stg-row-main">
              <div class="stg-row-title"><b title={tree.path}>{tree.title}</b>{!v.free && <Badge tone="accent">In use</Badge>}</div>
              <span class="faint xs">{v.why}</span>
            </div>
            <span class="stg-size">{measured(tree.bytes, tree.complete)}</span>
            <span class="stg-row-act">
              {tree.patch && <a class="btn btn-sm btn-ghost" href={href(["d", devId, "w", wsId, "agent", "continuous", "patch", tree.task, tree.patch.id])}>Patch</a>}
              <IconButton icon="trash" label={`Delete worktree ${tree.title}`} disabled={!tree.canDelete || !!deleting} onClick={() => void removeOne(tree)} />
            </span>
          </div>;
        })}
      </div>}
      {!trees.length && <p class="faint small stg-note">No Doroko worktrees for this workspace.</p>}

      <div class="stg-list">
        <div class="stg-list-head eyebrow">Git data</div>
        <div class="stg-row">
          <div class="stg-row-main">
            <b>Forget missing worktrees</b>
            <span class="faint xs">Clears Git's records of worktree folders that no longer exist. Quick and safe.</span>
            {gitResult?.action === "prune" && <span class="xs stg-result">{gitResult.pruned ? `Removed ${gitResult.pruned} stale record${gitResult.pruned === 1 ? "" : "s"}.` : "Nothing to clear."}</span>}
          </div>
          <Button sm disabled={!!gitBusy} onClick={() => void maintain("prune")}>{gitBusy === "prune" ? "Clearing…" : "Clear"}</Button>
        </div>
        <div class="stg-row">
          <div class="stg-row-main">
            <b>Compact Git data</b>
            <span class="faint xs">Runs git gc: packs history and drops old leftovers. Can take a few minutes.</span>
            {gitResult?.action === "gc" && <span class="xs stg-result">{gitResult.before > gitResult.after ? `Freed ${diskSize(gitResult.before - gitResult.after)} (${diskSize(gitResult.before)} → ${diskSize(gitResult.after)}).` : `Already compact (${diskSize(gitResult.after)}).`}</span>}
          </div>
          <Button sm disabled={!!gitBusy} onClick={() => void maintain("gc")}>{gitBusy === "gc" ? "Compacting…" : "Compact"}</Button>
        </div>
      </div>
      <p class="faint xs stg-note">Sizes are estimates. Git data shared by worktrees counts toward the workspace folder.</p>
    </>}
    {cleanup && <CleanupSheet devId={devId} wsId={wsId} trees={freeable} onClose={() => setCleanup(false)} onDone={() => void usage.reload()} />}
  </div>;
}

/** Pick which idle worktrees to delete (all by default), then delete them one by one with progress. */
function CleanupSheet({ devId, wsId, trees, onClose, onDone }: { devId: string; wsId: string; trees: Worktree[]; onClose: () => void; onDone: () => void }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(trees.map(keyOf)));
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const chosen = trees.filter((t) => picked.has(keyOf(t)));
  const bytes = chosen.reduce((n, t) => n + t.bytes, 0);
  const toggle = (key: string, on: boolean) => setPicked((cur) => { const next = new Set(cur); if (on) next.add(key); else next.delete(key); return next; });

  const run = async () => {
    if (!chosen.length || progress) return;
    setProgress({ done: 0, total: chosen.length });
    let freed = 0;
    const failed: string[] = [];
    for (const [i, tree] of chosen.entries()) {
      try { await rpc(devId, "workspace.worktree.delete", { ws: wsId, task: tree.task, token: tree.token }); freed += tree.bytes; }
      catch (error) { failed.push(`${tree.title}: ${(error as Error).message}`); }
      setProgress({ done: i + 1, total: chosen.length });
    }
    // Also drop Git's records of anything that was already gone; harmless if the daemon predates this.
    try { await rpc(devId, "workspace.git.maintain", { ws: wsId, action: "prune" }); } catch { /* optional */ }
    if (freed) toast(`Freed ${diskSize(freed)} from ${chosen.length - failed.length} worktree${chosen.length - failed.length === 1 ? "" : "s"}`);
    if (failed.length) toast(`Could not delete ${failed.length}: ${failed[0]}`, true);
    onDone();
    onClose();
  };

  return <Sheet title="Free up space" onClose={() => { if (!progress) onClose(); }}>
    <p class="small stg-sheet-intro">These worktrees aren't in use. Doroko keeps each patch, its images and its history separately, and recreates a worktree if the agent works on that patch again.</p>
    <div class="stg-pick-head">
      <span class="faint xs">{chosen.length} of {trees.length} selected</span>
      <span class="cluster">
        <Button sm ghost disabled={!!progress} onClick={() => setPicked(new Set(trees.map(keyOf)))}>All</Button>
        <Button sm ghost disabled={!!progress} onClick={() => setPicked(new Set())}>None</Button>
      </span>
    </div>
    <div class="stg-pick">
      {trees.map((tree) => <label class="stg-pick-row" key={keyOf(tree)}>
        <input type="checkbox" checked={picked.has(keyOf(tree))} disabled={!!progress} onChange={(e) => toggle(keyOf(tree), (e.currentTarget as HTMLInputElement).checked)} />
        <span class="stg-row-main"><b>{tree.title}</b><span class="faint xs">{worktreeVerdict(tree).why}</span></span>
        <span class="stg-size">{diskSize(tree.bytes)}</span>
      </label>)}
    </div>
    {progress && <div class="stg-progress" role="status"><div class="stg-bar"><i class="stg-seg-free" style={{ width: share(progress.done, progress.total) }} /></div><span class="faint xs">Deleting {Math.min(progress.done + 1, progress.total)} of {progress.total}…</span></div>}
    <Button primary block disabled={!chosen.length || !!progress} onClick={() => void run()}>
      {progress ? "Deleting…" : `Delete ${chosen.length} worktree${chosen.length === 1 ? "" : "s"} · ${diskSize(bytes)}`}
    </Button>
  </Sheet>;
}
