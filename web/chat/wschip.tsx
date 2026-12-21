import { useEffect, useState } from "preact/hooks";
import { rpc, toast } from "../api.ts";
import { Button, Sheet, Spinner } from "../ui.tsx";
import type { Branch } from "../wstypes.ts";
import { Icon } from "../icons.tsx";
import { href } from "../router.ts";

type Label = { name: string; path: string; branch?: string };
const cache = new Map<string, { at: number; v: Label }>();
const FRESH_MS = 30_000;

/** The conversation's workspace for the message box: repository and branch, or the folder (its full path on hover). */
function useWorkspaceLabel(devId: string, wsId: string): Label | null {
  const key = `${devId}:${wsId}`;
  const [v, setV] = useState<Label | null>(() => cache.get(key)?.v ?? null);
  useEffect(() => {
    let alive = true;
    const hit = cache.get(key);
    setV(hit?.v ?? null);
    if (hit && Date.now() - hit.at < FRESH_MS) return;
    void (async () => {
      try {
        const w = (await rpc<{ id: string; name: string; path: string; isGit: boolean }[]>(devId, "ws.list")).find((x) => x.id === wsId);
        if (!w) return;
        let branch: string | undefined;
        if (w.isGit) {
          const s = await rpc<{ branch: string; oid: string }>(devId, "git.status", { ws: wsId }).catch(() => null);
          if (s) branch = s.branch === "(detached)" ? `detached @ ${s.oid.slice(0, 7)}` : s.branch;
        }
        const label = { name: w.name, path: w.path, ...(branch ? { branch } : {}) };
        cache.set(key, { at: Date.now(), v: label });
        if (alive) setV(label);
      } catch { /* offline: no chip */ }
    })();
    return () => { alive = false; };
  }, [key]);
  return v;
}

/** Switch the workspace's branch, or start a new one, without leaving the conversation. */
function BranchSheet({ devId, wsId, current, onClose, onSwitched }: { devId: string; wsId: string; current: string; onClose: () => void; onSwitched: (b: string) => void }) {
  const [list, setList] = useState<Branch[] | null>(null), [err, setErr] = useState("");
  const [q, setQ] = useState(""), [busy, setBusy] = useState("");
  useEffect(() => { rpc<Branch[]>(devId, "git.branches", { ws: wsId }).then(setList, (e: Error) => setErr(e.message)); }, [devId, wsId]);
  const act = async (label: string, method: string, params: Record<string, unknown>, branch: string) => {
    setBusy(label);
    try { await rpc(devId, method, { ws: wsId, ...params }); toast(`On ${branch}`); onSwitched(branch); onClose(); }
    catch (e) { toast((e as Error).message, true); setBusy(""); }
  };
  const needle = q.trim().toLowerCase();
  const local = (list ?? []).filter((b) => !b.remote && (!needle || b.name.toLowerCase().includes(needle)));
  const remote = (list ?? []).filter((b) => b.remote && !b.name.endsWith("/HEAD") && (!needle || b.name.toLowerCase().includes(needle))
    && !(list ?? []).some((l) => !l.remote && l.name === b.name.replace(/^[^/]+\//, "")));
  const fresh = q.trim() && !(list ?? []).some((b) => b.name === q.trim());
  return (
    <Sheet title="Switch branch" scrollable onClose={onClose}>
      <input type="search" value={q} placeholder="Find or create a branch" aria-label="Find or create a branch" onInput={(e) => setQ(e.currentTarget.value)} />
      {err ? <p class="err-text small">{err}</p> : !list ? <Spinner /> : <div class="branch-pick">
        {fresh && <button type="button" class="item" disabled={!!busy} onClick={() => void act("create", "git.branch.create", { name: q.trim() }, q.trim())}>
          <span class="item-lead"><Icon name="plus" size={15} /><span class="item-main">Create <b>{q.trim()}</b> from {current}</span></span></button>}
        {local.map((b) => (
          <button type="button" class="item" key={b.name} aria-current={b.current ? "true" : undefined} disabled={!!busy || b.current} onClick={() => void act(b.name, "git.checkout", { branch: b.name }, b.name)}>
            <span class="item-lead"><Icon name="branch" size={15} /><span class="item-main truncate">{b.name}</span></span>
            <span class="item-end">{b.current ? "current" : busy === b.name ? "switching…" : b.upstream && <span class="truncate">{b.upstream}</span>}</span>
          </button>
        ))}
        {remote.length > 0 && <p class="faint xs branch-pick-label">Remote</p>}
        {remote.map((b) => {
          const name = b.name.replace(/^[^/]+\//, "");
          return <button type="button" class="item" key={b.name} disabled={!!busy} onClick={() => void act(b.name, "git.checkout", { branch: name }, name)}>
            <span class="item-lead"><Icon name="globe" size={15} /><span class="item-main truncate">{b.name}</span></span>
            <span class="item-end">{busy === b.name ? "checking out…" : ""}</span>
          </button>;
        })}
        {!local.length && !remote.length && !fresh && <p class="faint small">No branches match.</p>}
      </div>}
      <p class="faint xs">Switching changes the files the agent works on. Uncommitted changes go with you, or git refuses if they conflict.</p>
      <Button block onClick={onClose}>Close</Button>
    </Sheet>
  );
}

export function WorkspaceChip({ devId, wsId }: { devId: string; wsId: string }) {
  const l = useWorkspaceLabel(devId, wsId);
  const [picking, setPicking] = useState(false), [, tick] = useState(0);
  if (!l) return null;
  const title = l.branch ? `${l.name} on ${l.branch} · ${l.path}` : l.path;
  const label = <><Icon name={l.branch ? "branch" : "folder"} size={13} /><span class="truncate">{l.name}{l.branch && <span class="faint"> · {l.branch}</span>}</span></>;
  if (!l.branch) return <a class="model-chip ws-chip" href={href(["d", devId, "w", wsId, "files"])} title={title}>{label}</a>;
  const switched = (b: string) => { const v = { ...l, branch: b }; cache.set(`${devId}:${wsId}`, { at: Date.now(), v }); Object.assign(l, v); tick((n) => n + 1); };
  return <>
    <button type="button" class="model-chip ws-chip" title={`${title} · tap to switch branch`} aria-haspopup="dialog" onClick={() => setPicking(true)}>{label}</button>
    {picking && <BranchSheet devId={devId} wsId={wsId} current={l.branch} onClose={() => setPicking(false)} onSwitched={switched} />}
  </>;
}
