import { useEffect, useMemo, useState } from "preact/hooks";
import type { ThreadSummary, Turn } from "../../shared/agentchat.ts";
import { rpc, toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { go } from "../router.ts";
import { Button, IconButton, Sheet } from "../ui.tsx";
import { filesOf, kindOf } from "./activity.ts";
import { fileSuggester } from "./file-suggester.ts";
import { type Place, fileHref } from "./message.tsx";

/**
 * What a conversation is working with, in one place: how full its context is, the branch and what is uncommitted, the files it read and
 * changed, what is pinned (given to the agent with every message), and what was brought in from elsewhere. All of it comes from the
 * conversation itself and from the device; nothing here goes through the server in the clear.
 */
type GitStatus = { branch: string; ahead: number; behind: number; upstream: string; entries: { path: string }[] };

/** The workspace's git state, read again whenever the conversation moves on (a reply ended, files changed). */
export function useGitStatus(devId: string, wsId: string, key: unknown) {
  const [g, setG] = useState<GitStatus | null>(null);
  useEffect(() => {
    let alive = true;
    rpc<GitStatus>(devId, "git.status", { ws: wsId }).then((r) => { if (alive) setG(r); }, () => { if (alive) setG(null); });
    return () => { alive = false; };
  }, [devId, wsId, key]);
  return g;
}

/** "main · 3 changed · ↑2": the branch at a glance; opens the workspace's changes. */
export function GitChip({ g, at }: { g: GitStatus | null; at: Place }) {
  if (!g?.branch) return null;
  const n = g.entries.length;
  return (
    <button type="button" class="git-chip desk-only" onClick={() => go(["d", at.devId, "w", at.wsId, "git"], { g: "changes" })}
      title={`Branch ${g.branch}${n ? `, ${n} uncommitted change${n === 1 ? "" : "s"}` : ", nothing uncommitted"}${g.ahead ? `, ${g.ahead} to push` : ""}${g.behind ? `, ${g.behind} to pull` : ""}`}>
      <Icon name="branch" size={13} /><span class="truncate">{g.branch}</span>
      {n > 0 && <span class="git-n">{n}</span>}
      {g.ahead > 0 && <span class="faint">↑{g.ahead}</span>}{g.behind > 0 && <span class="faint">↓{g.behind}</span>}
    </button>
  );
}

type FileUse = { path: string; reads: number; edits: number };
/** Every workspace file the conversation's agent read or changed, most-changed first. */
export function filesUsed(turns: Turn[], root = ""): FileUse[] {
  const m = new Map<string, FileUse>();
  for (const t of turns) for (const b of t.blocks) {
    if (b.k !== "tool" || b.status === "error") continue;
    const k = kindOf(b.name);
    if (k !== "read" && k !== "edit") continue;
    for (const f of filesOf(b, root)) {
      if (/^(\/|[A-Za-z]:)/.test(f)) continue; // outside the workspace
      const u = m.get(f) ?? { path: f, reads: 0, edits: 0 };
      if (k === "edit") u.edits++; else u.reads++;
      m.set(f, u);
    }
  }
  return [...m.values()].sort((a, b) => b.edits - a.edits || b.reads - a.reads || a.path.localeCompare(b.path));
}

const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export function ContextSheet({ meta, turns, at, git, warn, onCompact, onClose, onChanged }: {
  meta: ThreadSummary; turns: Turn[]; at: Place; git: GitStatus | null; warn: number; onCompact?: () => void; onClose: () => void; onChanged: () => void;
}) {
  const used = useMemo(() => filesUsed(turns, at.root), [turns, at.root]);
  const pins = meta.pins ?? [];
  const [q, setQ] = useState(""), [found, setFound] = useState<string[]>([]), [busy, setBusy] = useState(false), [all, setAll] = useState(false);
  const suggest = useMemo(() => fileSuggester(at.devId, at.wsId), [at.devId, at.wsId]);
  useEffect(() => {
    if (!q.trim()) { setFound([]); return; }
    let alive = true;
    const t = setTimeout(() => void suggest(q.trim()).then((r) => { if (alive) setFound(r.slice(0, 8)); }, () => {}), 200);
    return () => { alive = false; clearTimeout(t); };
  }, [q]);
  const savePins = async (next: string[]) => {
    setBusy(true);
    try { await rpc(at.devId, "chat.pins", { thread: at.threadId, pins: next }); onChanged(); }
    catch (e) { toast(/invalid request|unknown method/i.test((e as Error).message) ? "Update this device's daemon to pin files" : (e as Error).message, true); }
    finally { setBusy(false); }
  };
  const pin = (p: string) => { const clean = p.replace(/\/$/, ""); if (!pins.includes(clean)) void savePins([...pins, clean]); setQ(""); };
  const ctx = meta.context ?? 0, pct = Math.min(100, Math.round((ctx / warn) * 100));
  const images = turns.reduce((n, t) => n + t.attachments.length, 0);
  const shown = all ? used : used.slice(0, 12);

  return (
    <Sheet title="Context" large scrollable onClose={onClose}>
      <div class="ctx">
        <section class="ctx-sec">
          <h3>Active context</h3>
          <div class="ctx-meter"><span class={pct >= 100 ? "over" : pct >= 75 ? "high" : ""}><i class={`w${Math.min(100, Math.round(pct / 5) * 5)}`} /></span><b>{ctx ? tokens(ctx) : "–"}</b><span class="faint xs">tokens re-read with every message</span></div>
          {ctx >= warn * 0.75 && onCompact && <p class="small">The conversation is getting long. Compacting replaces the history with a summary, so each message costs less. <Button sm onClick={onCompact}>Compact now</Button></p>}
        </section>

        {git?.branch && <section class="ctx-sec">
          <h3>Workspace</h3>
          <p class="small"><Icon name="branch" size={13} /> <b>{git.branch}</b>{git.upstream && <span class="faint"> · tracking {git.upstream}</span>}{git.ahead ? ` · ${git.ahead} to push` : ""}{git.behind ? ` · ${git.behind} to pull` : ""}</p>
          <p class="small">{git.entries.length ? <a href={`#/d/${at.devId}/w/${at.wsId}/git?g=changes`}>{git.entries.length} uncommitted change{git.entries.length === 1 ? "" : "s"}</a> : <span class="faint">Nothing uncommitted.</span>}</p>
        </section>}

        <section class="ctx-sec">
          <h3>Pinned <span class="faint xs">given to the agent with every message</span></h3>
          {pins.length > 0 ? <ul class="ctx-files">{pins.map((p) => (
            <li key={p}><a href={fileHref(at, p)} class="mono truncate">{p}</a><IconButton icon="x" label={`Unpin ${p}`} disabled={busy} onClick={() => void savePins(pins.filter((x) => x !== p))} /></li>
          ))}</ul> : <p class="faint small">Nothing pinned. Pin the files this conversation keeps coming back to.</p>}
          <div class="ctx-add">
            <Icon name="search" size={14} />
            <input type="search" value={q} placeholder="Find a file or folder to pin" aria-label="Find a file or folder to pin" onInput={(e) => setQ(e.currentTarget.value)} />
          </div>
          {found.length > 0 && <ul class="ctx-found">{found.map((f) => <li key={f}><button type="button" onClick={() => pin(f)} disabled={busy}><Icon name={f.endsWith("/") ? "folder" : "file"} size={13} /><span class="mono truncate">{f}</span><Icon name="plus" size={13} /></button></li>)}</ul>}
        </section>

        <section class="ctx-sec">
          <h3>Files in this conversation <span class="faint xs">{used.length}</span></h3>
          {used.length ? <ul class="ctx-files">{shown.map((u) => (
            <li key={u.path}>
              <a href={fileHref(at, u.path)} class="mono truncate" title={u.path}>{u.path}</a>
              <span class="ctx-use">{u.edits > 0 && <span class="badge badge-accent">edited{u.edits > 1 ? ` ×${u.edits}` : ""}</span>}{u.reads > 0 && <span class="badge">read{u.reads > 1 ? ` ×${u.reads}` : ""}</span>}</span>
              {!pins.includes(u.path) && <IconButton icon="plus" label={`Pin ${u.path}`} disabled={busy} onClick={() => pin(u.path)} />}
            </li>
          ))}</ul> : <p class="faint small">The agent has not opened any files yet.</p>}
          {used.length > shown.length && <Button sm ghost onClick={() => setAll(true)}>Show all {used.length}</Button>}
        </section>

        {(meta.from || images > 0) && <section class="ctx-sec">
          <h3>Brought in</h3>
          {meta.from && <p class="small"><Icon name="share" size={13} /> {meta.from.fork ? "Forked" : "Handed over"} from {meta.from.agent} on {meta.from.device} ({meta.from.workspace}): the agent read that history first.</p>}
          {images > 0 && <p class="small"><Icon name="image" size={13} /> {images} image{images === 1 ? "" : "s"} attached in this conversation.</p>}
        </section>}
      </div>
    </Sheet>
  );
}
