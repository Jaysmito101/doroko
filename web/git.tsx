import { useState } from "preact/hooks";
import { ago, rpc, toast, useLoad } from "./api.ts";
import { Icon } from "./icons.tsx";
import { type Route, go, href } from "./router.ts";
import { StatusBadge } from "./files.tsx";
import { type Branch, type Commit, type Entry, type Run, type Stash, type Status, type Tag } from "./wstypes.ts";
import { treeRows } from "./filetree.ts";
import { useFlag } from "./prefs.ts";
import { GitHubTab } from "./github.tsx";
import { Badge, Button, Card, Empty, ErrorBox, FilePath, IconButton, Item, List, Notice, Section, Segmented, Sheet, Spinner } from "./ui.tsx";

const SUBS = [["changes", "Changes"], ["history", "History"], ["branches", "Branches"], ["stash", "Stashes"], ["pulls", "Pull requests"]] as const;
type Sub = (typeof SUBS)[number][0];
const OPNAME = { merge: "Merge", revert: "Revert", "cherry-pick": "Cherry-pick", rebase: "Rebase" } as const;

/** Fetch / Pull / Push for the current branch, with the pull strategy behind an options sheet. */
export function SyncBar({ status: s, run, busy }: { status: Status | null; run: Run; busy: string }) {
  const [opts, setOpts] = useState(false);
  if (!s) return null;
  const detached = s.branch === "(detached)";
  const noRemote = s.hasRemote === false;
  return (
    <div class="syncbar">
      <div class="syncinfo">
        <Icon name="branch" size={16} />
        <b class="truncate">{detached ? "detached @ " + s.oid.slice(0, 7) : s.branch}</b>
        {s.upstream && <span class="faint small mono">↑{s.ahead} ↓{s.behind}</span>}
        {!s.upstream && !detached && <Badge tone="warn">not published</Badge>}
      </div>
      <div class="cluster">
        <Button sm disabled={!!busy || noRemote} onClick={() => run("Fetch", "git.fetch")}>Fetch</Button>
        <Button sm disabled={!!busy || !s.behind} onClick={() => run("Pull", "git.pull", { mode: "ff-only" })}>Pull{s.behind ? ` ${s.behind}` : ""}</Button>
        <IconButton icon="settings" label="Pull options" onClick={() => setOpts(true)} />
        {!s.upstream && !detached
          ? <Button sm primary disabled={!!busy || noRemote} title={noRemote ? "No remote is configured (git remote add origin <url> on the device)" : "Push this new branch and set its upstream"} onClick={() => run("Publish", "git.push")}>Publish</Button>
          : <Button sm disabled={!!busy || !s.ahead} onClick={() => run("Push", "git.push")}>Push{s.ahead ? ` ${s.ahead}` : ""}</Button>}
      </div>
      {opts && <Sheet title="Pull" onClose={() => setOpts(false)}>
        <div class="stack loose">
          <p class="small faint">Pulling brings in what others pushed to <b>{s.upstream || "the remote"}</b>.</p>
          <Button block disabled={!!busy || !s.upstream} onClick={async () => { setOpts(false); await run("Pull", "git.pull", { mode: "ff-only" }); }}>Fast-forward only</Button>
          <p class="xs faint">Safe: does nothing if your branch and the remote have both moved.</p>
          <Button block disabled={!!busy || !s.upstream} onClick={async () => { setOpts(false); await run("Pull (merge)", "git.pull", { mode: "merge" }); }}>Pull and merge</Button>
          <p class="xs faint">Creates a merge commit when both moved. If there are conflicts you resolve them here.</p>
        </div>
      </Sheet>}
    </div>
  );
}

/** Shown while a merge / revert / cherry-pick / rebase is open: continue once conflicts are resolved, or abort. */
export function OpBanner({ status: s, run, busy, base }: { status: Status; run: Run; busy: string; base: string[] }) {
  if (!s.op) return null;
  const left = s.entries.filter((e) => e.conflict).length;
  const name = OPNAME[s.op];
  const abort = async () => { if (confirm(`Abort the ${name.toLowerCase()}? Everything goes back to how it was before it started.`)) await run("Abort", "git.op.abort"); };
  return (
    <Notice tone={left ? "danger" : "warn"} action={<div class="cluster">
      {left > 0 && <Button sm onClick={() => go([...base, "git"], { g: "changes" })}>Resolve</Button>}
      <Button sm primary disabled={!!busy || left > 0} onClick={() => run(s.op === "merge" ? "Commit merge" : "Continue", "git.op.continue")}>{s.op === "merge" ? "Commit merge" : "Continue"}</Button>
      <Button sm danger disabled={!!busy} onClick={abort}>Abort</Button>
    </div>}>
      <b>{name} in progress.</b> {left ? `${left} file${left === 1 ? " has" : "s have"} conflicts to resolve.` : "All conflicts are resolved; finish it to continue."}
    </Notice>
  );
}

export function GitTab({ devId, wsId, base, route, status, run, busy, loading }: {
  devId: string; wsId: string; base: string[]; route: Route; status: Status | null; run: Run; busy: string; loading: boolean;
}) {
  const sub = (SUBS.find(([id]) => id === route.q.get("g"))?.[0] ?? "changes") as Sub;
  const nav = (
    <nav class="subnav" aria-label="Git sections">
      {SUBS.map(([id, label]) => <a key={id} href={href([...base, "git"], { g: id })} aria-current={sub === id ? "page" : undefined}>{label}{id === "changes" && !!status?.entries.length && <span class="chip">{status.entries.length}</span>}</a>)}
    </nav>
  );
  return (
    <div class="stack loose gittab">
      <SyncBar status={status} run={run} busy={busy} />
      {status && <OpBanner status={status} run={run} busy={busy} base={base} />}
      {nav}
      {sub === "changes" && <Changes devId={devId} wsId={wsId} base={base} route={route} status={status} run={run} busy={busy} loading={loading} />}
      {sub === "history" && <History devId={devId} wsId={wsId} base={base} route={route} />}
      {sub === "branches" && <Branches devId={devId} wsId={wsId} run={run} busy={busy} status={status} />}
      {sub === "stash" && <Stashes devId={devId} wsId={wsId} run={run} busy={busy} />}
      {sub === "pulls" && <GitHubTab devId={devId} wsId={wsId} base={base} route={route} status={status} />}
    </div>
  );
}

// ---------------- changes ----------------
function Changes({ base, route, status, run, busy, loading, devId, wsId }: { devId: string; wsId: string; base: string[]; route: Route; status: Status | null; run: Run; busy: string; loading: boolean }) {
  const [msg, setMsg] = useState("");
  const [amend, setAmend] = useState(false);
  const [tree, setTree] = useFlag("gittree", false); // optional folder hierarchy (remembered on this browser)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  if (!status) return loading ? <Spinner /> : null;
  const staged = status.entries.filter((e) => !e.untracked && !e.conflict && e.index !== ".");
  const unstaged = status.entries.filter((e) => !e.untracked && !e.conflict && e.worktree !== ".");
  const untracked = status.entries.filter((e) => e.untracked);
  const conflicts = status.entries.filter((e) => e.conflict);
  const cur = route.q.get("path"), curMode = route.q.get("mode");
  const q = (extra: Record<string, string>) => ({ g: "changes", ...extra });
  const open = (e: Entry, mode: "staged" | "working") => go([...base, "git"], q({ view: "diff", mode, path: e.path }));
  const discard = async (paths: string[], what: string) => {
    if (!confirm(`Discard unstaged changes to ${what}? This cannot be undone.`)) return;
    await run("Discard", "git.discard", { paths: paths.slice(0, 200) });
  };
  const row = (e: Entry, mode: "staged" | "working", letter: string, isStaged: boolean, key: string, depth = -1, name = "") => (
    <div class={"frow" + (cur === e.path && curMode === mode ? " sel" : "")} key={key}>
      <button type="button" class="check" aria-pressed={isStaged} aria-label={isStaged ? `Unstage ${e.path}` : `Stage ${e.path}`} disabled={!!busy}
        onClick={() => run(isStaged ? "Unstage" : "Stage", isStaged ? "git.unstage" : "git.stage", { paths: [e.path] })}>
        <span class="check-box">{isStaged && <Icon name="check" size={14} />}</span>
      </button>
      <button type="button" class="fmain" style={depth >= 0 ? { paddingLeft: 12 + depth * 16 } : undefined} onClick={() => open(e, mode)}>
        <StatusBadge letter={letter} />{depth >= 0 ? <span class="fpath"><span class="fname">{name}</span></span> : <FilePath path={e.path} />}
      </button>
      {mode === "working" && letter !== "?" && <button type="button" class="fdiscard" aria-label={`Discard changes to ${e.path}`} title="Discard changes" disabled={!!busy} onClick={() => discard([e.path], e.path)}><Icon name="undo" size={16} /></button>}
    </div>
  );
  /** One group of files, as a flat list or (optionally) as a folder tree where a folder row stages, unstages or discards everything inside it. */
  const files = (list: Entry[], mode: "staged" | "working", scope: string, letterOf: (e: Entry) => string, isStaged: boolean) => {
    if (!tree) return list.map((e) => row(e, mode, letterOf(e), isStaged, scope + e.path));
    return treeRows(list, (e) => e.path, collapsed, scope).map((r) => {
      if (r.kind === "file") return row(r.item, mode, letterOf(r.item), isStaged, scope + r.item.path, r.depth, r.name);
      const paths = r.files.map((e) => e.path);
      const tracked = mode === "working" && scope !== "?" ? r.files.filter((e) => !e.untracked).map((e) => e.path) : [];
      return (
        <div class="frow fdirrow" key={"d" + r.key}>
          <button type="button" class="check" aria-pressed={isStaged} aria-label={`${isStaged ? "Unstage" : "Stage"} everything in ${r.name}`} disabled={!!busy}
            onClick={() => run(isStaged ? "Unstage" : "Stage", isStaged ? "git.unstage" : "git.stage", { paths: paths.slice(0, 200) })}>
            <span class="check-box">{isStaged && <Icon name="check" size={14} />}</span>
          </button>
          <button type="button" class="fmain" style={{ paddingLeft: 12 + r.depth * 16 }} aria-expanded={r.open}
            onClick={() => setCollapsed((cur) => { const n = new Set(cur); if (n.has(r.key)) n.delete(r.key); else n.add(r.key); return n; })}>
            <Icon name="chevron-right" size={14} class={"fchev" + (r.open ? " open" : "")} /><Icon name="folder" size={16} class="faint" />
            <span class="fpath"><span class="fname">{r.name}</span></span><span class="faint small">{r.files.length}</span>
          </button>
          {tracked.length > 0 && <button type="button" class="fdiscard" aria-label={`Discard changes to ${tracked.length} files in ${r.name}`} title="Discard changes in this folder" disabled={!!busy} onClick={() => discard(tracked, `${tracked.length} file${tracked.length === 1 ? "" : "s"} in ${r.name}`)}><Icon name="undo" size={16} /></button>}
        </div>
      );
    });
  };
  const group = (title: string, count: number, rows: any, action?: any) => <Section title={`${title} · ${count}`} action={action}><List>{rows}</List></Section>;
  const canCommit = !busy && (amend ? true : staged.length > 0 && !!msg.trim()) && !conflicts.length;
  const doCommit = async () => {
    const r = await run(amend ? "Amend" : "Commit", "git.commit", { message: msg, ...(amend ? { amend: true } : {}) });
    if (r) { setMsg(""); setAmend(false); }
  };
  // Commit and push in one go: only when the branch already tracks a remote branch (a plain push), and never with "amend" (that would need a force push).
  const canPush = !!status.upstream && status.branch !== "(detached)" && status.hasRemote !== false && !amend;
  const doCommitPush = async () => {
    const r = await run("Commit", "git.commit", { message: msg });
    if (!r) return;
    setMsg(""); setAmend(false);
    await run("Push", "git.push"); // if this fails the commit is still there and the error says why
  };
  void devId; void wsId;
  return (
    <div class="stack loose">
      {status.entries.length > 0 && <div class="cluster fview"><Segmented label="How files are listed" value={tree ? "tree" : "list"} options={[["list", "List"], ["tree", "Tree"]]} onChange={(v) => setTree(v === "tree")} /></div>}
      {!status.entries.length && <Card><Empty icon="check" title="Working tree clean">Nothing to commit.</Empty></Card>}
      {conflicts.length > 0 && group("Conflicts", conflicts.length, conflicts.map((e) => (
        <div class={"frow" + (cur === e.path && route.q.get("view") === "conflict" ? " sel" : "")} key={e.path}>
          <button type="button" class="fmain" onClick={() => go([...base, "git"], q({ view: "conflict", path: e.path }))}><StatusBadge letter="U" /><FilePath path={e.path} /><span class="faint small">Resolve</span></button>
        </div>)))}
      {staged.length > 0 && group("Staged", staged.length, files(staged, "staged", "s", (e) => e.index, true),
        <Button sm ghost disabled={!!busy} onClick={() => run("Unstage all", "git.unstage", { paths: staged.map((e) => e.path).slice(0, 200) })}>Unstage all</Button>)}
      {unstaged.length > 0 && group("Changes", unstaged.length, files(unstaged, "working", "u", (e) => e.worktree, false),
        <Button sm ghost disabled={!!busy} onClick={() => run("Stage all", "git.stage", { paths: [...unstaged, ...untracked].map((e) => e.path).slice(0, 200) })}>Stage all</Button>)}
      {untracked.length > 0 && group("Untracked", untracked.length, files(untracked, "working", "?", () => "?", false))}

      <div class="commitbar">
        <textarea rows={2} aria-label="Commit message" value={msg} maxLength={4000} onInput={(e) => setMsg((e.target as HTMLTextAreaElement).value)}
          placeholder={amend ? "New message (leave empty to keep the old one)" : staged.length ? `Commit message (${staged.length} staged)` : "Stage changes to commit"} />
        <div class="commitbtns">
          <Button primary disabled={!canCommit} onClick={doCommit}>{amend ? "Amend" : "Commit"}</Button>
          {canPush && <Button sm disabled={!canCommit} onClick={doCommitPush} title={`Commit, then push to ${status.upstream}`}>Commit &amp; push</Button>}
        </div>
      </div>
      <label class="inline-check"><input type="checkbox" checked={amend} onChange={(e) => setAmend((e.target as HTMLInputElement).checked)} /> Amend last commit <span class="faint xs">(rewrites it; avoid once pushed)</span></label>
      {conflicts.length > 0 && <p class="faint xs">Resolve the conflicts before committing.</p>}
      <div class="cluster">
        <Button sm icon="undo" disabled={!!busy} onClick={() => { if (confirm("Undo the last commit? Its changes stay staged so nothing is lost.")) void run("Undo commit", "git.undo"); }}>Undo last commit</Button>
      </div>
    </div>
  );
}

// ---------------- history ----------------
function History({ devId, wsId, base, route }: { devId: string; wsId: string; base: string[]; route: Route }) {
  const path = route.q.get("path") ?? undefined;
  const [extra, setExtra] = useState<Commit[]>([]);
  const [more, setMore] = useState(true);
  const first = useLoad(() => rpc<Commit[]>(devId, "git.log", { ws: wsId, limit: 30, ...(path ? { path } : {}) }), [devId, wsId, path]);
  const all = [...(first.data ?? []), ...extra];
  const loadMore = async () => {
    try {
      const r = await rpc<Commit[]>(devId, "git.log", { ws: wsId, limit: 30, skip: all.length, ...(path ? { path } : {}) });
      setExtra([...extra, ...r]); if (r.length < 30) setMore(false);
    } catch (e) { toast((e as Error).message, true); }
  };
  const cur = route.q.get("hash");
  return (
    <div class="stack">
      {path && <div class="cluster small"><span class="faint">History of</span><span class="chip mono">{path}</span><a class="btn-link" href={href([...base, "git"], { g: "history" })}>Show all</a></div>}
      {first.error && <ErrorBox msg={first.error} retry={first.reload} />}
      {first.loading && !first.data && <Spinner />}
      <List>
        {all.map((c) => (
          <Item col key={c.hash} selected={cur === c.hash} href={href([...base, "git"], { g: "history", view: "commit", hash: c.hash, ...(path ? { path } : {}) })}>
            <div class="item-title">{c.subject}</div>
            <div class="item-sub">{c.author} · {ago(c.at)} · <span class="mono">{c.hash.slice(0, 7)}</span></div>
            {c.refs && <div class="cluster">{c.refs.split(", ").map((r) => <Badge tone="accent" mono key={r}>{r.replace("HEAD -> ", "")}</Badge>)}</div>}
          </Item>
        ))}
        {first.data?.length === 0 && <p class="faint small pad">No commits{path ? " touch this file" : " yet"}.</p>}
      </List>
      {first.data && more && first.data.length >= 30 && <Button block onClick={loadMore}>Load more</Button>}
    </div>
  );
}

// ---------------- branches & tags ----------------
function Branches({ devId, wsId, run, busy, status }: { devId: string; wsId: string; run: Run; busy: string; status: Status | null }) {
  const { data, error, loading, reload } = useLoad(() => rpc<Branch[]>(devId, "git.branches", { ws: wsId }), [devId, wsId], 10000, (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "git");
  const tags = useLoad(() => rpc<Tag[]>(devId, "git.tag.list", { ws: wsId }), [devId, wsId]);
  const [name, setName] = useState("");
  const [tag, setTag] = useState("");
  const [mergeFor, setMergeFor] = useState<Branch | null>(null);
  const local = data?.filter((b) => !b.remote) ?? [], remote = data?.filter((b) => b.remote) ?? [];
  const cur = local.find((x) => x.current)?.name ?? "the current branch";
  const after = async <T,>(p: Promise<T>) => { const r = await p; reload(); tags.reload(); return r; };
  const checkout = (b: Branch) => (b.current ? null : after(run("Switch to " + b.name, "git.checkout", { branch: b.name })));
  const checkoutRemote = (b: Branch) => after(run("Check out " + b.name, "git.checkout", { branch: b.name.replace(/^[^/]+\//, "") }));
  const remove = async (b: Branch) => { if (confirm(`Delete branch "${b.name}"? Only fully merged branches can be deleted; git refuses otherwise.`)) await after(run("Delete branch", "git.branch.delete", { name: b.name })); };
  const create = async () => { if (await after(run("Create branch", "git.branch.create", { name: name.trim() }))) setName(""); };
  const createTag = async () => { if (await after(run("Create tag", "git.tag.create", { name: tag.trim() }))) setTag(""); };
  const doMerge = async (mode: "ff-only" | "merge") => { const b = mergeFor!; setMergeFor(null); await after(run("Merge", "git.merge", { name: b.name, mode })); };
  void status;
  return (
    <div class="stack loose">
      <div class="input-row">
        <input aria-label="New branch name" placeholder="New branch name" value={name} autocapitalize="none" autocorrect="off" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        <Button primary disabled={!!busy || !name.trim()} onClick={create}>Create</Button>
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data && <Spinner />}
      <Section title="Local"><List>{local.map((b) => (
        <div class={"item" + (b.current ? " sel" : "")} key={b.name}>
          <button type="button" class="item-link" disabled={!!busy} onClick={() => checkout(b)}>
            <span class="item-lead"><Icon name="branch" size={16} /><span class="truncate">{b.name}</span></span>
            <span class="item-end">{b.current ? <Badge tone="accent">current</Badge> : b.upstream}</span>
          </button>
          {!b.current && <>
            <Button sm disabled={!!busy} onClick={() => setMergeFor(b)}>Merge</Button>
            <IconButton icon="trash" label={`Delete ${b.name}`} disabled={!!busy} onClick={() => remove(b)} />
          </>}
        </div>))}</List></Section>
      {remote.length > 0 && <Section title="Remote"><List>{remote.map((b) => (
        <div class="item" key={b.name}>
          <span class="item-lead"><Icon name="branch" size={16} /><span class="truncate">{b.name}</span></span>
          <Button sm disabled={!!busy} onClick={() => checkoutRemote(b)}>Check out</Button>
        </div>))}</List></Section>}

      <Section title={`Tags${tags.data ? ` · ${tags.data.length}` : ""}`}>
        <div class="input-row">
          <input aria-label="New tag name" placeholder="New tag at HEAD" value={tag} autocapitalize="none" autocorrect="off" onInput={(e) => setTag((e.target as HTMLInputElement).value)} />
          <Button disabled={!!busy || !tag.trim()} onClick={createTag}>Tag</Button>
        </div>
        <List>{tags.data?.map((t) => (
          <div class="item" key={t.name}>
            <span class="item-lead"><Icon name="tag" size={16} /><span class="truncate">{t.name}</span></span>
            <span class="item-end mono">{t.hash}</span>
            <IconButton icon="trash" label={`Delete tag ${t.name}`} disabled={!!busy} onClick={async () => { if (confirm(`Delete tag "${t.name}" locally?`)) await after(run("Delete tag", "git.tag.delete", { name: t.name })); }} />
          </div>))}
          {tags.data?.length === 0 && <p class="faint small pad">No tags.</p>}</List>
      </Section>

      {mergeFor && <Sheet title={`Merge ${mergeFor.name}`} onClose={() => setMergeFor(null)}>
        <div class="stack loose">
          <p class="small faint">Merge <b>{mergeFor.name}</b> into <b>{cur}</b>.</p>
          <Button block onClick={() => doMerge("ff-only")}>Fast-forward only</Button>
          <p class="xs faint">Safe: does nothing if the branches have diverged.</p>
          <Button block onClick={() => doMerge("merge")}>Merge (create a merge commit)</Button>
          <p class="xs faint">If both sides changed the same lines you will resolve the conflicts in the Changes tab, or abort.</p>
        </div>
      </Sheet>}
    </div>
  );
}

// ---------------- stashes ----------------
function Stashes({ devId, wsId, run, busy }: { devId: string; wsId: string; run: Run; busy: string }) {
  const { data, error, loading, reload } = useLoad(() => rpc<{ stashes: Stash[] }>(devId, "git.stash", { ws: wsId, action: "list" }), [devId, wsId]);
  const [msg, setMsg] = useState("");
  const act = async (label: string, action: string, index?: number) => { await run(label, "git.stash", { action, ...(index === undefined ? {} : { index }), ...(action === "push" && msg.trim() ? { message: msg.trim() } : {}) }); reload(); };
  return (
    <div class="stack loose">
      <div class="input-row">
        <input aria-label="Stash message" placeholder="Stash message (optional)" value={msg} maxLength={200} onInput={(e) => setMsg((e.target as HTMLInputElement).value)} />
        <Button primary disabled={!!busy} onClick={async () => { await act("Stash", "push"); setMsg(""); }}>Stash</Button>
      </div>
      <p class="faint xs">Stashes tracked changes (staged and unstaged); untracked files stay where they are.</p>
      {error && (/invalid request/i.test(error)
        ? <Notice tone="warn">This device or the server is running an older version that does not support listing stashes. Update both (<span class="mono">doroko update</span> on the device, then restart the server) to use Stashes.</Notice>
        : <ErrorBox msg={error} retry={reload} />)}
      {loading && !data && <Spinner />}
      <List>
        {data?.stashes.map((s) => (
          <div class="item" key={s.index}>
            <span class="item-lead item-col"><span class="truncate">{s.message.replace(/^(WIP on|On) [^:]+: /, "")}</span><span class="faint xs">stash@{"{"}{s.index}{"}"} · {ago(s.at)}</span></span>
            <Button sm disabled={!!busy} onClick={() => act("Apply", "apply", s.index)}>Apply</Button>
            <Button sm disabled={!!busy || s.index !== 0} title={s.index !== 0 ? "Pop works on the newest stash; apply this one then drop it" : ""} onClick={() => act("Pop", "pop")}>Pop</Button>
            <IconButton icon="trash" label={`Drop stash ${s.index}`} disabled={!!busy} onClick={async () => { if (confirm("Drop this stash? Its changes are lost.")) await act("Drop", "drop", s.index); }} />
          </div>))}
        {data?.stashes.length === 0 && <p class="faint small pad">No stashes.</p>}
      </List>
    </div>
  );
}
