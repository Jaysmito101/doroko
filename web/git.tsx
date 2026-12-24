import { useEffect, useMemo, useState } from "preact/hooks";
import { ago, rpc, toast, useLoad } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { type Route, go, href } from "./router.ts";
import { fileIconName, StatusBadge } from "./files.tsx";
import { TreeFileRow, TreeFolderRow } from "./tree.tsx";
import { type Branch, type Commit, type Entry, type GitRemote, type Run, type Stash, type Status, type Submodule, type Tag } from "./wstypes.ts";
import { treeRows } from "./filetree.ts";
import { useFlag } from "./prefs.ts";
import { GitHubTab } from "./github.tsx";
import { Badge, Button, Card, Empty, ErrorBox, Field, FilePath, IconButton, List, Notice, Section, Segmented, Select, Sheet, Spinner } from "./ui.tsx";

const SUBS: readonly [string, string, IconName][] = [
  ["changes", "Changes", "changes"],
  ["history", "History", "history"],
  ["branches", "Branches", "branch"],
  ["stash", "Stashes", "stash"],
  ["remotes", "Remotes", "link"],
  ["submodules", "Submodules", "folder"],
  ["pulls", "Pull requests", "merge"],
];
type Sub = "changes" | "history" | "branches" | "stash" | "remotes" | "submodules" | "pulls";
const OPNAME = { merge: "Merge", revert: "Revert", "cherry-pick": "Cherry-pick", rebase: "Rebase" } as const;

/** Fetch / Pull / Push for the current branch, with the pull strategy behind an options sheet. */
export function SyncBar({ devId, wsId, status: s, run, busy }: { devId: string; wsId: string; status: Status | null; run: Run; busy: string }) {
  const [opts, setOpts] = useState(false);
  const [pushRemote, setPushRemote] = useState("");
  const remotes = useLoad<GitRemote[]>(
    () => rpc<GitRemote[]>(devId, "git.remotes", { ws: wsId }), [devId, wsId], 30_000,
    (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "git",
  );
  useEffect(() => {
    const choices = remotes.data ?? [];
    if (!choices.some((r) => r.name === pushRemote)) {
      const upstream = s?.upstream ? choices.find((r) => s.upstream.startsWith(r.name + "/"))?.name : undefined;
      setPushRemote(upstream ?? choices[0]?.name ?? "");
    }
  }, [remotes.data, s?.upstream, pushRemote]);
  if (!s) return null;
  const detached = s.branch === "(detached)";
  const noRemote = s.hasRemote === false;
  const hasMultiRemotes = !!remotes.data && remotes.data.length > 1;
  return (
    <div class="syncbar">
      <div class="syncbar-main">
        <div class="syncinfo">
          <span class="git-branch-pill">
            <Icon name="branch" size={14} />
            <b class="truncate">{detached ? "detached @ " + s.oid.slice(0, 7) : s.branch}</b>
          </span>
          {s.upstream && <span class="git-upstream truncate" title={s.upstream}>{s.upstream}</span>}
          {s.upstream && s.ahead > 0 && <Badge tone="accent" mono>↑{s.ahead}</Badge>}
          {s.upstream && s.behind > 0 && <Badge tone="warn" mono>↓{s.behind}</Badge>}
          {s.upstream && s.ahead === 0 && s.behind === 0 && <span class="faint xs">Up to date</span>}
          {!s.upstream && !detached && <Badge tone="warn">Local only</Badge>}
          {noRemote && <Badge tone="neutral">No remote</Badge>}
        </div>
        <div class="git-sync-actions">
          <Button sm icon="refresh" disabled={!!busy || noRemote} onClick={() => run("Fetch", "git.fetch")}>Fetch</Button>
          <div class="git-split">
            <Button sm primary={s.behind > 0 && s.ahead === 0} icon="arrow-down" disabled={!!busy || !s.behind}
              onClick={() => run("Pull", "git.pull", { mode: "ff-only" })}>
              Pull{s.behind ? ` ${s.behind}` : ""}
            </Button>
            <button type="button" class="btn btn-sm git-split-more" aria-label="Pull options" title="Pull options"
              disabled={!!busy || noRemote} onClick={() => setOpts(true)}>
              <Icon name="chevron-down" size={14} />
            </button>
          </div>
          {!s.upstream && !detached
            ? <Button sm primary icon="send" disabled={!!busy || noRemote}
                title={noRemote ? "No remote is configured; add one in the Remotes section" : "Push this new branch and set its upstream"}
                onClick={() => run("Publish", "git.push")}>Publish</Button>
            : <Button sm primary={s.ahead > 0} icon="send" disabled={!!busy || !s.ahead}
                onClick={() => run("Push", "git.push")}>Push{s.ahead ? ` ${s.ahead}` : ""}</Button>}
        </div>
      </div>

      {hasMultiRemotes && !detached && (
        <div class="git-sync-remotes">
          <Select sm label="Choose a push remote" value={pushRemote} onChange={setPushRemote} placeholder="Remote…"
            options={remotes.data!.map((remote) => ({ value: remote.name, label: remote.name, hint: remote.githubRepo ?? undefined }))} />
          <Button sm disabled={!!busy || !pushRemote} onClick={() => run("Push to " + pushRemote, "git.push", { remote: pushRemote })}>
            Push to {pushRemote || "…"}
          </Button>
        </div>
      )}

      {opts && <Sheet title="Pull options" onClose={() => setOpts(false)}>
        <div class="stack loose">
          <p class="small faint">Bring in commits from <b>{s.upstream || "the remote"}</b>.</p>
          <div class="stack tight">
            <Button block disabled={!!busy || !s.upstream} onClick={async () => { setOpts(false); await run("Pull", "git.pull", { mode: "ff-only" }); }}>Fast-forward only</Button>
            <p class="xs faint">Safe: does nothing if your branch and the remote have diverged.</p>
          </div>
          <div class="stack tight">
            <Button block disabled={!!busy || !s.upstream} onClick={async () => { setOpts(false); await run("Pull (merge)", "git.pull", { mode: "merge" }); }}>Pull and merge</Button>
            <p class="xs faint">Creates a merge commit when both sides moved. Conflicts can be resolved in Changes.</p>
          </div>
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
      {SUBS.map(([id, label, icon]) => (
        <a key={id} href={href([...base, "git"], { g: id })} aria-current={sub === id ? "page" : undefined}>
          <Icon name={icon} size={14} />
          <span>{label}</span>
          {id === "changes" && !!status?.entries.length && <span class="git-subnav-count">{status.entries.length}</span>}
        </a>
      ))}
    </nav>
  );
  return (
    <div class="stack gittab">
      <SyncBar devId={devId} wsId={wsId} status={status} run={run} busy={busy} />
      {status && <OpBanner status={status} run={run} busy={busy} base={base} />}
      {nav}
      {sub === "changes" && <Changes devId={devId} wsId={wsId} base={base} route={route} status={status} run={run} busy={busy} loading={loading} />}
      {sub === "history" && <History devId={devId} wsId={wsId} base={base} route={route} />}
      {sub === "branches" && <Branches devId={devId} wsId={wsId} run={run} busy={busy} status={status} />}
      {sub === "stash" && <Stashes devId={devId} wsId={wsId} run={run} busy={busy} />}
      {sub === "remotes" && <Remotes devId={devId} wsId={wsId} run={run} busy={busy} />}
      {sub === "submodules" && <Submodules devId={devId} wsId={wsId} run={run} busy={busy} />}
      {sub === "pulls" && <GitHubTab devId={devId} wsId={wsId} base={base} route={route} status={status} run={run} busy={busy} />}
    </div>
  );
}

// ---------------- remotes & submodules ----------------
function Remotes({ devId, wsId, run, busy }: { devId: string; wsId: string; run: Run; busy: string }) {
  const { data, error, loading, reload } = useLoad<GitRemote[]>(
    () => rpc<GitRemote[]>(devId, "git.remotes", { ws: wsId }), [devId, wsId], 30_000,
    (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "git",
  );
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [editUrl, setEditUrl] = useState("");
  const after = async (method: string, params: Record<string, unknown>, label: string) => {
    const result = await run(label, method, params);
    if (result !== null) { await reload(); return true; }
    return false;
  };
  const add = async (event: Event) => {
    event.preventDefault();
    if (await after("git.remote.add", { name: name.trim(), url: url.trim() }, "Add remote")) {
      setName(""); setUrl(""); setShowAdd(false);
    }
  };
  const saveUrl = async (remote: GitRemote) => {
    if (await after("git.remote.set-url", { name: remote.name, url: editUrl.trim() }, "Update remote URL")) { setEditing(null); setEditUrl(""); }
  };
  const remove = async (remote: GitRemote) => {
    if (!confirm(`Remove remote "${remote.name}"? Its remote-tracking refs and URL configuration will be removed; local branches and commits stay.`)) return;
    await after("git.remote.remove", { name: remote.name }, "Remove remote");
  };
  const addOpen = showAdd || data?.length === 0;
  return (
    <div class="stack loose">
      <Section title={`Configured remotes${data ? ` · ${data.length}` : ""}`} action={
        <div class="cluster">
          <IconButton icon="refresh" label="Refresh remotes" disabled={loading} onClick={() => void reload()} />
          {data && data.length > 0 && (
            <Button sm primary={!addOpen} ghost={addOpen} icon={addOpen ? "x" : "plus"} onClick={() => setShowAdd(!addOpen)}>
              {addOpen ? "Cancel" : "Add remote"}
            </Button>
          )}
        </div>
      }>
        {addOpen && (
          <Card class="git-tool-card">
            <div class="git-tool-title"><div><b>Add a remote</b><p class="small faint">Connect another hosted repository for fetch and push.</p></div></div>
            <form class="git-form" onSubmit={add}>
              <Field label="Remote name" id="git-remote-name"><input id="git-remote-name" value={name} maxLength={64} autocapitalize="none" autocorrect="off" placeholder="origin" onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} /></Field>
              <Field label="Repository URL" id="git-remote-url" hint="HTTPS or SSH. Uses your device's Git credential manager or SSH agent."><input id="git-remote-url" value={url} maxLength={2048} autocapitalize="none" autocorrect="off" spellcheck={false} placeholder="https://github.com/owner/repo.git or git@github.com:owner/repo.git" onInput={(e) => setUrl((e.currentTarget as HTMLInputElement).value)} /></Field>
              <Button type="submit" primary disabled={!!busy || !name.trim() || !url.trim()}>Add remote</Button>
            </form>
            <p class="hint">Credentials embedded in URLs are rejected and remote URLs are never sent back to the dashboard.</p>
          </Card>
        )}
        {error && <ErrorBox msg={error} retry={() => void reload()} />}
        {loading && !data && <Spinner />}
        {data?.length === 0 && <Card><Empty icon="link" title="No remotes configured">Add a remote above to fetch or publish branches.</Empty></Card>}
        {data && data.length > 0 && <List>{data.map((remote) => (
          <div class="git-config-row" key={remote.name}>
            <div class="git-config-main">
              <div class="cluster"><Icon name="link" size={15} class="faint" /><b class="mono">{remote.name}</b>{remote.githubRepo && <Badge tone="accent">{remote.githubRepo}</Badge>}</div>
              <div class="small faint">{remote.host ?? "Repository host unavailable"}</div>
              {editing === remote.name && <div class="git-edit-url">
                <Field label={`New URL for ${remote.name}`} id={`remote-edit-${remote.name}`} hint="Enter the full HTTPS or SSH URL. The saved URL stays private until replaced."><input id={`remote-edit-${remote.name}`} value={editUrl} maxLength={2048} autocapitalize="none" autocorrect="off" spellcheck={false} placeholder="https://… or git@host:owner/repo.git" onInput={(e) => setEditUrl((e.currentTarget as HTMLInputElement).value)} /></Field>
                <div class="cluster"><Button sm primary disabled={!!busy || !editUrl.trim()} onClick={() => void saveUrl(remote)}>Save URL</Button><Button sm ghost disabled={!!busy} onClick={() => { setEditing(null); setEditUrl(""); }}>Cancel</Button></div>
              </div>}
            </div>
            <div class="git-config-actions">
              <Button sm icon="refresh" disabled={!!busy} onClick={() => void after("git.fetch", { remote: remote.name }, `Fetch ${remote.name}`)}>Fetch</Button>
              {editing !== remote.name && <Button sm ghost disabled={!!busy} onClick={() => { setEditing(remote.name); setEditUrl(""); }}>Change URL</Button>}
              <IconButton icon="trash" label={`Remove ${remote.name}`} class="btn-danger" disabled={!!busy} onClick={() => void remove(remote)} />
            </div>
          </div>
        ))}</List>}
      </Section>
    </div>
  );
}

const SUBMODULE_STATE: Record<Submodule["state"], { label: string; tone: "ok" | "warn" | "danger" | "neutral" }> = {
  ready: { label: "At recorded commit", tone: "ok" },
  uninitialized: { label: "Not initialized", tone: "warn" },
  changed: { label: "Commit differs from parent", tone: "warn" },
  conflict: { label: "Conflict", tone: "danger" },
};

function Submodules({ devId, wsId, run, busy }: { devId: string; wsId: string; run: Run; busy: string }) {
  const { data, error, loading, reload } = useLoad<Submodule[]>(
    () => rpc<Submodule[]>(devId, "git.submodule.list", { ws: wsId }), [devId, wsId], 30_000,
    (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "git",
  );
  const [showAdd, setShowAdd] = useState(false);
  const [url, setUrl] = useState("");
  const [path, setPath] = useState("");
  const [branch, setBranch] = useState("");
  const after = async (method: string, params: Record<string, unknown>, label: string) => {
    const result = await run(label, method, params);
    if (result !== null) { await reload(); return true; }
    return false;
  };
  const add = async (event: Event) => {
    event.preventDefault();
    if (await after("git.submodule.add", { url: url.trim(), path: path.trim(), ...(branch.trim() ? { branch: branch.trim() } : {}) }, "Add submodule")) {
      setUrl(""); setPath(""); setBranch(""); setShowAdd(false);
    }
  };
  const updateLatest = async (module?: Submodule) => {
    const target = module ? `"${module.path}"` : "all submodules";
    if (!confirm(`Update ${target} to the latest commit on its configured branch? The parent repository will show the changed gitlink as an unstaged change.`)) return;
    await after("git.submodule.update", { mode: "latest", ...(module ? { path: module.path } : {}) }, "Update submodules to latest");
  };
  const remove = async (module: Submodule) => {
    if (!confirm(`Remove submodule "${module.path}"? This stages its removal from the parent repository. Local or untracked files inside it must be saved or removed first.`)) return;
    await after("git.submodule.remove", { path: module.path }, "Remove submodule");
  };
  const modules = data ?? [];
  const addOpen = showAdd || data?.length === 0;
  return (
    <div class="stack loose">
      <Section title={`Submodules${data ? ` · ${data.length}` : ""}`} action={
        <div class="cluster">
          <IconButton icon="refresh" label="Refresh submodules" disabled={loading} onClick={() => void reload()} />
          {data && data.length > 0 && (
            <Button sm primary={!addOpen} ghost={addOpen} icon={addOpen ? "x" : "plus"} onClick={() => setShowAdd(!addOpen)}>
              {addOpen ? "Cancel" : "Add submodule"}
            </Button>
          )}
        </div>
      }>
        {addOpen && (
          <Card class="git-tool-card">
            <div class="git-tool-title"><div><b>Add a submodule</b><p class="small faint">Track another Git repository at a path in this workspace.</p></div></div>
            <form class="git-form git-submodule-form" onSubmit={add}>
              <Field label="Repository URL" id="git-submodule-url" hint="HTTPS or SSH; authentication comes from the device."><input id="git-submodule-url" value={url} maxLength={2048} autocapitalize="none" autocorrect="off" spellcheck={false} placeholder="https://github.com/owner/repo.git" onInput={(e) => setUrl((e.currentTarget as HTMLInputElement).value)} /></Field>
              <Field label="Workspace path" id="git-submodule-path"><input id="git-submodule-path" value={path} maxLength={1024} autocapitalize="none" autocorrect="off" spellcheck={false} placeholder="vendor/library" onInput={(e) => setPath((e.currentTarget as HTMLInputElement).value)} /></Field>
              <Field label="Branch (optional)" id="git-submodule-branch" hint="Leave empty to follow the repository default branch."><input id="git-submodule-branch" value={branch} maxLength={200} autocapitalize="none" autocorrect="off" placeholder="main" onInput={(e) => setBranch((e.currentTarget as HTMLInputElement).value)} /></Field>
              <Button type="submit" primary disabled={!!busy || !url.trim() || !path.trim()}>Add submodule</Button>
            </form>
            <p class="hint">Adding a submodule clones it and stages the .gitmodules file and pinned repository commit.</p>
          </Card>
        )}

        {error && <ErrorBox msg={error} retry={() => void reload()} />}
        {loading && !data && <Spinner />}
        {data?.length === 0 && <Card><Empty icon="folder" title="No submodules yet">Add one above. Existing submodules appear here with their pinned commit and checkout state.</Empty></Card>}
        {!!modules.length && <>
          <Notice tone="accent">Pinned updates restore the commit recorded by this repository. Latest updates follow each submodule's configured branch and leave the new commit as a change in the parent repository.</Notice>
          <div class="cluster git-submodule-actions">
            <Button sm disabled={!!busy || !modules.some((m) => m.state === "uninitialized")} onClick={() => void after("git.submodule.init", {}, "Initialize submodules")}>Initialize missing</Button>
            <Button sm disabled={!!busy} onClick={() => void after("git.submodule.update", { mode: "recorded" }, "Restore recorded commits")}>Restore recorded commits</Button>
            <Button sm disabled={!!busy} onClick={() => void updateLatest()}>Update all to latest</Button>
            <Button sm ghost disabled={!!busy} onClick={() => void after("git.submodule.sync", {}, "Sync submodule URLs")}>Sync URLs</Button>
          </div>
          <List>{modules.map((module) => {
            const state = SUBMODULE_STATE[module.state];
            return <div class="git-config-row git-submodule-row" key={module.path}>
              <div class="git-config-main">
                <div class="cluster"><Icon name="folder" size={15} class="faint" /><b class="mono">{module.path}</b><Badge tone={state.tone}>{state.label}</Badge></div>
                <div class="cluster small faint"><span>{module.host}</span>{module.githubRepo && <span>· {module.githubRepo}</span>}{module.branch && <span>· tracks {module.branch}</span>}{module.nested > 0 && <span>· {module.nested} nested</span>}</div>
                <div class="small faint">{module.commit ? <>{module.state === "uninitialized" ? "Pinned commit" : "Checked-out commit"} <code>{module.commit.slice(0, 12)}</code></> : "No checkout yet"}</div>
              </div>
              <div class="git-config-actions">
                {module.state === "uninitialized"
                  ? <Button sm primary disabled={!!busy} onClick={() => void after("git.submodule.init", { path: module.path }, `Initialize ${module.path}`)}>Initialize</Button>
                  : <Button sm disabled={!!busy} onClick={() => void after("git.submodule.update", { mode: "recorded", path: module.path }, `Restore ${module.path}`)}>Restore pin</Button>}
                <Button sm ghost disabled={!!busy} onClick={() => void updateLatest(module)}>Update latest</Button>
                <Button sm ghost disabled={!!busy} onClick={() => void after("git.submodule.sync", { path: module.path }, `Sync ${module.path}`)}>Sync URL</Button>
                <IconButton icon="trash" label={`Remove ${module.path}`} class="btn-danger" disabled={!!busy} onClick={() => void remove(module)} />
              </div>
            </div>;
          })}</List>
        </>}
      </Section>
    </div>
  );
}

// ---------------- changes ----------------
function Changes({ base, route, status, run, busy, loading, devId, wsId }: { devId: string; wsId: string; base: string[]; route: Route; status: Status | null; run: Run; busy: string; loading: boolean }) {
  const [msg, setMsg] = useState("");
  const [amend, setAmend] = useState(false);
  const [tree, setTree] = useFlag("gittree", false); // optional folder hierarchy (remembered on this browser)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [filterQ, setFilterQ] = useState("");
  if (!status) return loading ? <Spinner /> : null;
  const fq = filterQ.trim().toLowerCase();
  const visibleEntries = fq ? status.entries.filter((e) => e.path.toLowerCase().includes(fq)) : status.entries;
  const staged = visibleEntries.filter((e) => !e.untracked && !e.conflict && e.index !== ".");
  const unstaged = visibleEntries.filter((e) => !e.untracked && !e.conflict && e.worktree !== ".");
  const untracked = visibleEntries.filter((e) => e.untracked);
  const conflicts = visibleEntries.filter((e) => e.conflict);
  const allStagedCount = status.entries.filter((e) => !e.untracked && !e.conflict && e.index !== ".").length;
  const allConflictsCount = status.entries.filter((e) => e.conflict).length;
  const allUnstagedCount = status.entries.filter((e) => e.untracked || (!e.conflict && e.worktree !== ".")).length;
  const cur = route.q.get("path"), curMode = route.q.get("mode");
  const q = (extra: Record<string, string>) => ({ g: "changes", ...extra });
  const open = (e: Entry, mode: "staged" | "working") => go([...base, "git"], q({ view: "diff", mode, path: e.path }));
  const discard = async (paths: string[], what: string) => {
    if (!confirm(`Discard unstaged changes to ${what}? This cannot be undone.`)) return;
    await run("Discard", "git.discard", { paths: paths.slice(0, 200) });
  };
  const row = (e: Entry, mode: "staged" | "working", letter: string, isStaged: boolean, key: string, depth = -1, name = "") => {
    const check = (
      <button type="button" class="check" aria-pressed={isStaged} aria-label={isStaged ? `Unstage ${e.path}` : `Stage ${e.path}`} disabled={!!busy}
        onClick={() => run(isStaged ? "Unstage" : "Stage", isStaged ? "git.unstage" : "git.stage", { paths: [e.path] })}>
        <span class="check-box">{isStaged && <Icon name="check" size={14} />}</span>
      </button>
    );
    const discardBtn = mode === "working" && letter !== "?"
      ? <button type="button" class="fdiscard" aria-label={`Discard changes to ${e.path}`} title="Discard changes" disabled={!!busy} onClick={() => discard([e.path], e.path)}><Icon name="undo" size={16} /></button>
      : null;
    if (depth >= 0) {
      return (
        <TreeFileRow
          key={key}
          depth={depth}
          icon={fileIconName(name)}
          selected={cur === e.path && curMode === mode}
          rowClass="frow ftreerow"
          mainClass="fmain"
          lead={check}
          badge={<StatusBadge letter={letter} />}
          label={<span class="fname">{name}</span>}
          onClick={() => open(e, mode)}
          trailing={discardBtn}
        />
      );
    }
    return (
      <div class={"frow" + (cur === e.path && curMode === mode ? " sel" : "")} key={key}>
        {check}
        <button type="button" class="fmain" onClick={() => open(e, mode)}>
          <StatusBadge letter={letter} />
          <FilePath path={e.path} />
        </button>
        {discardBtn}
      </div>
    );
  };
  /** One group of files, as a flat list or (optionally) as a folder tree where a folder row stages, unstages or discards everything inside it. */
  const files = (list: Entry[], mode: "staged" | "working", scope: string, letterOf: (e: Entry) => string, isStaged: boolean) => {
    if (!tree) return list.map((e) => row(e, mode, letterOf(e), isStaged, scope + e.path));
    return treeRows(list, (e) => e.path, collapsed, scope).map((r) => {
      if (r.kind === "file") return row(r.item, mode, letterOf(r.item), isStaged, scope + r.item.path, r.depth, r.name);
      const paths = r.files.map((e) => e.path);
      const tracked = mode === "working" && scope !== "?" ? r.files.filter((e) => !e.untracked).map((e) => e.path) : [];
      return (
        <TreeFolderRow
          key={"d" + r.key}
          depth={r.depth}
          open={r.open}
          rowClass="frow fdirrow"
          mainClass="fmain"
          onToggle={() => setCollapsed((cur) => { const n = new Set(cur); if (n.has(r.key)) n.delete(r.key); else n.add(r.key); return n; })}
          lead={
            <button type="button" class="check" aria-pressed={isStaged} aria-label={`${isStaged ? "Unstage" : "Stage"} everything in ${r.name}`} disabled={!!busy}
              onClick={() => run(isStaged ? "Unstage" : "Stage", isStaged ? "git.unstage" : "git.stage", { paths: paths.slice(0, 200) })}>
              <span class="check-box">{isStaged && <Icon name="check" size={14} />}</span>
            </button>
          }
          label={<span class="fname mono">{r.name}</span>}
          end={<span class="git-tree-count">{r.files.length}</span>}
          trailing={tracked.length > 0 ? <button type="button" class="fdiscard" aria-label={`Discard changes to ${tracked.length} files in ${r.name}`} title="Discard changes in this folder" disabled={!!busy} onClick={() => discard(tracked, `${tracked.length} file${tracked.length === 1 ? "" : "s"} in ${r.name}`)}><Icon name="undo" size={16} /></button> : null}
        />
      );
    });
  };
  const conflictRows = () => {
    if (!tree) return conflicts.map((e) => (
      <div class={"frow fconflict" + (cur === e.path && route.q.get("view") === "conflict" ? " sel" : "")} key={e.path}>
        <button type="button" class="fmain" onClick={() => go([...base, "git"], q({ view: "conflict", path: e.path }))}>
          <StatusBadge letter="U" />
          <FilePath path={e.path} />
          <Badge tone="danger">Resolve</Badge>
        </button>
      </div>
    ));
    return treeRows(conflicts, (e) => e.path, collapsed, "c").map((r) => {
      if (r.kind === "dir") return (
        <TreeFolderRow
          key={"dc" + r.key}
          depth={r.depth}
          open={r.open}
          rowClass="frow fdirrow fconflict"
          mainClass="fmain"
          onToggle={() => setCollapsed((cur) => { const n = new Set(cur); if (n.has(r.key)) n.delete(r.key); else n.add(r.key); return n; })}
          label={<span class="fname mono">{r.name}</span>}
          end={<span class="git-tree-count">{r.files.length}</span>}
        />
      );
      const e = r.item;
      return (
        <TreeFileRow
          key={"c" + e.path}
          depth={r.depth}
          icon={fileIconName(r.name)}
          selected={cur === e.path && route.q.get("view") === "conflict"}
          rowClass="frow fconflict ftreerow"
          mainClass="fmain"
          badge={<StatusBadge letter="U" />}
          label={<span class="fname">{r.name}</span>}
          end={<Badge tone="danger">Resolve</Badge>}
          onClick={() => go([...base, "git"], q({ view: "conflict", path: e.path }))}
        />
      );
    });
  };
  const toggleAllDirs = () => {
    const keys = [
      ...treeRows(conflicts, (e) => e.path, new Set(), "c"),
      ...treeRows(staged, (e) => e.path, new Set(), "s"),
      ...treeRows(unstaged, (e) => e.path, new Set(), "u"),
      ...treeRows(untracked, (e) => e.path, new Set(), "?"),
    ].filter((r) => r.kind === "dir").map((r) => r.key);
    setCollapsed((cur) => (cur.size > 0 ? new Set() : new Set(keys)));
  };
  const group = (title: string, count: number, rows: any, action?: any) => (
    <Section title={`${title} · ${count}`} action={action}><List>{rows}</List></Section>
  );
  const canCommit = !busy && (amend ? true : allStagedCount > 0 && !!msg.trim()) && !allConflictsCount;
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
  const onMsgKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && canCommit) { e.preventDefault(); void doCommit(); }
  };
  const summaryParts = [
    allConflictsCount && `${allConflictsCount} conflict${allConflictsCount === 1 ? "" : "s"}`,
    allStagedCount && `${allStagedCount} staged`,
    allUnstagedCount && `${allUnstagedCount} unstaged`,
  ].filter(Boolean);
  void devId; void wsId;

  return (
    <div class="stack git-changes">
      {status.entries.length > 0 && (
        <div class="git-changes-bar">
          <span class="small faint">{summaryParts.join(" · ")}</span>
          <div class="cluster">
            {tree && (
              <IconButton icon="fold-all" label={collapsed.size > 0 ? "Expand all folders" : "Collapse all folders"} onClick={toggleAllDirs} />
            )}
            <div class="cluster fview">
              <Segmented label="How files are listed" value={tree ? "tree" : "list"} options={[["list", "List"], ["tree", "Tree"]]} onChange={(v) => setTree(v === "tree")} />
            </div>
          </div>
        </div>
      )}
      {(status.entries.length > 6 || filterQ) && (
        <div class="git-search">
          <Icon name="search" size={16} />
          <input type="search" aria-label="Filter changed files" placeholder="Filter changed files…" value={filterQ}
            autocapitalize="none" autocorrect="off" spellcheck={false}
            onInput={(e) => setFilterQ((e.currentTarget as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === "Escape" && filterQ) { e.preventDefault(); setFilterQ(""); } }} />
        </div>
      )}
      {!status.entries.length && (
        <Card>
          <Empty icon="check" title="Working tree clean">No uncommitted changes to review.</Empty>
        </Card>
      )}
      {status.entries.length > 0 && visibleEntries.length === 0 && (
        <Card>
          <Empty icon="search" title="No matching files">
            <Button sm onClick={() => setFilterQ("")}>Clear filter</Button>
          </Empty>
        </Card>
      )}
      {conflicts.length > 0 && group("Conflicts", conflicts.length, conflictRows())}
      {staged.length > 0 && group("Staged", staged.length, files(staged, "staged", "s", (e) => e.index, true),
        <Button sm ghost disabled={!!busy} onClick={() => run("Unstage all", "git.unstage", { paths: staged.map((e) => e.path).slice(0, 200) })}>Unstage all</Button>)}
      {unstaged.length > 0 && group("Changes", unstaged.length, files(unstaged, "working", "u", (e) => e.worktree, false),
        <Button sm ghost disabled={!!busy} onClick={() => run("Stage all", "git.stage", { paths: [...unstaged, ...untracked].map((e) => e.path).slice(0, 200) })}>Stage all</Button>)}
      {untracked.length > 0 && group("Untracked", untracked.length, files(untracked, "working", "?", () => "?", false),
        <Button sm ghost disabled={!!busy} onClick={() => run("Stage untracked", "git.stage", { paths: untracked.map((e) => e.path).slice(0, 200) })}>Stage {unstaged.length ? "untracked" : "all"}</Button>)}

      <div class="commitbar">
        <div class="git-commit-head">
          <span class="eyebrow">Commit</span>
          {allStagedCount > 0
            ? <Badge tone="ok">{allStagedCount} staged</Badge>
            : <span class="xs faint">{amend ? "Amending HEAD" : "Stage files to commit"}</span>}
        </div>
        <textarea rows={2} aria-label="Commit message" value={msg} maxLength={4000} onInput={(e) => setMsg((e.target as HTMLTextAreaElement).value)} onKeyDown={onMsgKey}
          placeholder={amend ? "New message (leave empty to keep the old one)" : allStagedCount ? `Commit message (${allStagedCount} staged)` : "Stage changes above, then write a commit message"} />
        <div class="git-commit-opts">
          <label class="inline-check"><input type="checkbox" checked={amend} onChange={(e) => setAmend((e.target as HTMLInputElement).checked)} /> Amend last commit</label>
          <Button sm ghost icon="undo" disabled={!!busy} onClick={() => { if (confirm("Undo the last commit? Its changes stay staged so nothing is lost.")) void run("Undo commit", "git.undo"); }}>Undo last commit</Button>
        </div>
        {allConflictsCount > 0 && <p class="faint xs">Resolve all conflicts before committing.</p>}
        <div class="commitbtns">
          <Button primary disabled={!canCommit} onClick={doCommit}>{amend ? "Amend" : "Commit"}</Button>
          {canPush && <Button disabled={!canCommit} onClick={doCommitPush} title={`Commit, then push to ${status.upstream}`}>Commit &amp; push</Button>}
        </div>
      </div>
    </div>
  );
}

// ---------------- history ----------------
function History({ devId, wsId, base, route }: { devId: string; wsId: string; base: string[]; route: Route }) {
  const path = route.q.get("path") ?? undefined;
  const [extra, setExtra] = useState<Commit[]>([]);
  const [more, setMore] = useState(true);
  const [query, setQuery] = useState("");
  const first = useLoad(() => rpc<Commit[]>(devId, "git.log", { ws: wsId, limit: 30, ...(path ? { path } : {}) }), [devId, wsId, path]);
  const all = [...(first.data ?? []), ...extra];
  const q = query.trim().toLowerCase();
  const shown = useMemo(() => (q
    ? all.filter((c) => `${c.subject} ${c.author} ${c.hash} ${c.refs}`.toLowerCase().includes(q))
    : all), [all, q]);
  const loadMore = async () => {
    try {
      const r = await rpc<Commit[]>(devId, "git.log", { ws: wsId, limit: 30, skip: all.length, ...(path ? { path } : {}) });
      setExtra([...extra, ...r]); if (r.length < 30) setMore(false);
    } catch (e) { toast((e as Error).message, true); }
  };
  const cur = route.q.get("hash");
  return (
    <div class="stack">
      {path && (
        <Notice tone="accent" action={<a class="btn btn-sm" href={href([...base, "git"], { g: "history" })}>Show all</a>}>
          History of <code>{path}</code>
        </Notice>
      )}
      {(all.length > 0 || query) && (
        <div class="git-search">
          <Icon name="search" size={16} />
          <input type="search" aria-label="Filter commits" placeholder="Filter commits by message, author, or hash" value={query}
            autocapitalize="none" autocorrect="off" spellcheck={false} onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); } }} />
        </div>
      )}
      {first.error && <ErrorBox msg={first.error} retry={first.reload} />}
      {first.loading && !first.data && <Spinner />}
      {first.data && shown.length === 0 ? (
        <Card>
          <Empty icon="history" title={q ? "No matching commits" : "No commits yet"}>
            {q ? <Button sm onClick={() => setQuery("")}>Clear filter</Button> : path ? "No commits touch this file." : undefined}
          </Empty>
        </Card>
      ) : shown.length > 0 && (
        <List>
          {shown.map((c) => {
            const refs = c.refs ? c.refs.split(", ").filter(Boolean) : [];
            return (
              <a class={"git-commit" + (cur === c.hash ? " sel" : "")} key={c.hash}
                href={href([...base, "git"], { g: "history", view: "commit", hash: c.hash, ...(path ? { path } : {}) })}>
                <span class="git-commit-dot" aria-hidden="true"><Icon name="commit" size={15} /></span>
                <span class="git-commit-main">
                  {refs.length > 0 && (
                    <span class="git-commit-refs">
                      {refs.map((r) => {
                        const isHead = r.startsWith("HEAD -> ");
                        const isTag = r.startsWith("tag: ");
                        const label = isHead ? r.slice(8) : isTag ? r.slice(5) : r;
                        return <Badge tone={isHead ? "accent" : isTag ? "ok" : "neutral"} mono key={r}>{label}</Badge>;
                      })}
                    </span>
                  )}
                  <span class="git-commit-subject">{c.subject}</span>
                  <span class="git-commit-meta">
                    <span>{c.author}</span>
                    <span>· {ago(c.at)}</span>
                    <span class="git-sha">{c.hash.slice(0, 7)}</span>
                  </span>
                </span>
              </a>
            );
          })}
        </List>
      )}
      {first.data && more && first.data.length >= 30 && !q && <Button block onClick={loadMore}>Load more</Button>}
    </div>
  );
}

// ---------------- branches & tags ----------------
function Branches({ devId, wsId, run, busy, status }: { devId: string; wsId: string; run: Run; busy: string; status: Status | null }) {
  const { data, error, loading, reload } = useLoad(() => rpc<Branch[]>(devId, "git.branches", { ws: wsId }), [devId, wsId], 10000, (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "git");
  const tags = useLoad(() => rpc<Tag[]>(devId, "git.tag.list", { ws: wsId }), [devId, wsId]);
  const [name, setName] = useState("");
  const [tag, setTag] = useState("");
  const [query, setQuery] = useState("");
  const [mergeFor, setMergeFor] = useState<Branch | null>(null);
  const q = query.trim().toLowerCase();
  const local = (data?.filter((b) => !b.remote) ?? []).filter((b) => !q || b.name.toLowerCase().includes(q) || b.upstream.toLowerCase().includes(q));
  const remote = (data?.filter((b) => b.remote) ?? []).filter((b) => !q || b.name.toLowerCase().includes(q));
  const shownTags = (tags.data ?? []).filter((t) => !q || `${t.name} ${t.subject}`.toLowerCase().includes(q));
  const cur = (data?.find((x) => !x.remote && x.current)?.name) ?? "the current branch";
  const after = async <T,>(p: Promise<T>) => { const r = await p; reload(); tags.reload(); return r; };
  const checkout = (b: Branch) => (b.current ? null : after(run("Switch to " + b.name, "git.checkout", { branch: b.name })));
  const checkoutRemote = (b: Branch) => after(run("Check out " + b.name, "git.checkout", { branch: b.name.replace(/^[^/]+\//, "") }));
  const remove = async (b: Branch) => { if (confirm(`Delete branch "${b.name}"? Only fully merged branches can be deleted; git refuses otherwise.`)) await after(run("Delete branch", "git.branch.delete", { name: b.name })); };
  const create = async (e?: Event) => { e?.preventDefault(); if (!name.trim() || busy) return; if (await after(run("Create branch", "git.branch.create", { name: name.trim() }))) setName(""); };
  const createTag = async (e?: Event) => { e?.preventDefault(); if (!tag.trim() || busy) return; if (await after(run("Create tag", "git.tag.create", { name: tag.trim() }))) setTag(""); };
  const doMerge = async (mode: "ff-only" | "merge") => { const b = mergeFor!; setMergeFor(null); await after(run("Merge", "git.merge", { name: b.name, mode })); };
  const totalCount = (data?.length ?? 0) + (tags.data?.length ?? 0);
  void status;
  return (
    <div class="stack loose">
      <div class="git-branch-top">
        <form class="input-row" onSubmit={create}>
          <input aria-label="New branch name" placeholder="Create a new branch…" value={name} autocapitalize="none" autocorrect="off" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          <Button type="submit" primary icon="plus" disabled={!!busy || !name.trim()}>Create</Button>
        </form>
        {(totalCount > 4 || query) && (
          <div class="git-search">
            <Icon name="search" size={16} />
            <input type="search" aria-label="Filter branches and tags" placeholder="Filter branches and tags…" value={query}
              autocapitalize="none" autocorrect="off" spellcheck={false} onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); } }} />
          </div>
        )}
      </div>

      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data && <Spinner />}

      <Section title={`Local branches · ${local.length}`}>
        {local.length === 0 ? (
          <Card><Empty icon="branch" title={q ? "No matching local branches" : "No local branches"} /></Card>
        ) : (
          <List>{local.map((b) => (
            <div class={"git-row" + (b.current ? " sel" : "")} key={b.name}>
              <div class="git-row-main">
                <div class="git-row-title">
                  <Icon name="branch" size={15} class={b.current ? "git-ico-accent" : "faint"} />
                  <span class="mono">{b.name}</span>
                  {b.current && <Badge tone="accent">current</Badge>}
                </div>
                <div class="git-row-sub">
                  <span>{b.upstream ? `tracks ${b.upstream}` : "local only"}</span>
                  {b.oid && <span class="git-sha">{b.oid.slice(0, 7)}</span>}
                </div>
              </div>
              {!b.current && (
                <div class="git-row-actions">
                  <Button sm disabled={!!busy} onClick={() => checkout(b)}>Switch</Button>
                  <Button sm ghost disabled={!!busy} onClick={() => setMergeFor(b)}>Merge</Button>
                  <IconButton icon="trash" label={`Delete ${b.name}`} class="btn-danger" disabled={!!busy} onClick={() => remove(b)} />
                </div>
              )}
            </div>
          ))}</List>
        )}
      </Section>

      {remote.length > 0 && (
        <Section title={`Remote branches · ${remote.length}`}>
          <List>{remote.map((b) => (
            <div class="git-row" key={b.name}>
              <div class="git-row-main">
                <div class="git-row-title">
                  <Icon name="branch" size={15} class="faint" />
                  <span class="mono">{b.name}</span>
                </div>
                {b.oid && <div class="git-row-sub"><span class="git-sha">{b.oid.slice(0, 7)}</span></div>}
              </div>
              <div class="git-row-actions">
                <Button sm disabled={!!busy} onClick={() => checkoutRemote(b)}>Check out</Button>
              </div>
            </div>
          ))}</List>
        </Section>
      )}

      <Section title={`Tags${tags.data ? ` · ${shownTags.length}` : ""}`}>
        <form class="input-row" onSubmit={createTag}>
          <input aria-label="New tag name" placeholder="New tag at HEAD…" value={tag} autocapitalize="none" autocorrect="off" onInput={(e) => setTag((e.target as HTMLInputElement).value)} />
          <Button type="submit" icon="tag" disabled={!!busy || !tag.trim()}>Tag</Button>
        </form>
        {shownTags.length === 0 ? (
          <Card><Empty icon="tag" title={q ? "No matching tags" : "No tags yet"} /></Card>
        ) : (
          <List>{shownTags.map((t) => (
            <div class="git-row" key={t.name}>
              <div class="git-row-main">
                <div class="git-row-title">
                  <Icon name="tag" size={15} class="faint" />
                  <span class="mono">{t.name}</span>
                  {t.annotated && <Badge>annotated</Badge>}
                </div>
                <div class="git-row-sub">
                  {t.subject && <span class="truncate">{t.subject}</span>}
                  {t.at > 0 && <span>{ago(t.at)}</span>}
                  <span class="git-sha">{t.hash.slice(0, 7)}</span>
                </div>
              </div>
              <div class="git-row-actions">
                <IconButton icon="trash" label={`Delete tag ${t.name}`} class="btn-danger" disabled={!!busy}
                  onClick={async () => { if (confirm(`Delete tag "${t.name}" locally?`)) await after(run("Delete tag", "git.tag.delete", { name: t.name })); }} />
              </div>
            </div>
          ))}</List>
        )}
      </Section>

      {mergeFor && <Sheet title={`Merge ${mergeFor.name}`} onClose={() => setMergeFor(null)}>
        <div class="stack loose">
          <p class="small faint">Merge <b>{mergeFor.name}</b> into <b>{cur}</b>.</p>
          <div class="stack tight">
            <Button block onClick={() => doMerge("ff-only")}>Fast-forward only</Button>
            <p class="xs faint">Safe: does nothing if the branches have diverged.</p>
          </div>
          <div class="stack tight">
            <Button block onClick={() => doMerge("merge")}>Merge (create a merge commit)</Button>
            <p class="xs faint">If both sides changed the same lines you will resolve the conflicts in the Changes tab, or abort.</p>
          </div>
        </div>
      </Sheet>}
    </div>
  );
}

// ---------------- stashes ----------------
function Stashes({ devId, wsId, run, busy }: { devId: string; wsId: string; run: Run; busy: string }) {
  const { data, error, loading, reload } = useLoad(() => rpc<{ stashes: Stash[] }>(devId, "git.stash", { ws: wsId, action: "list" }), [devId, wsId]);
  const [msg, setMsg] = useState("");
  const act = async (label: string, action: string, index?: number) => {
    const r = await run(label, "git.stash", { action, ...(index === undefined ? {} : { index }), ...(action === "push" && msg.trim() ? { message: msg.trim() } : {}) });
    reload();
    return r;
  };
  const pushStash = async (e?: Event) => {
    e?.preventDefault();
    if (busy) return;
    if (await act("Stash", "push")) setMsg("");
  };
  return (
    <div class="stack loose">
      <Card class="git-tool-card">
        <div class="git-tool-title"><div><b>Save changes to stash</b><p class="small faint">Temporarily shelve tracked staged and unstaged changes; untracked files stay in place.</p></div></div>
        <form class="input-row" onSubmit={pushStash}>
          <input aria-label="Stash message" placeholder="Stash message (optional)" value={msg} maxLength={200} onInput={(e) => setMsg((e.target as HTMLInputElement).value)} />
          <Button type="submit" primary icon="stash" disabled={!!busy}>Stash</Button>
        </form>
      </Card>

      {error && (/invalid request/i.test(error)
        ? <Notice tone="warn">This device or the server is running an older version that does not support listing stashes. Update both (<span class="mono">doroko update</span> on the device, then restart the server) to use Stashes.</Notice>
        : <ErrorBox msg={error} retry={reload} />)}
      {loading && !data && <Spinner />}
      {data && (
        <Section title={`Saved stashes · ${data.stashes.length}`} action={<IconButton icon="refresh" label="Refresh stashes" disabled={loading} onClick={reload} />}>
          {data.stashes.length === 0 ? (
            <Card><Empty icon="stash" title="No stashes yet">Shelved changes appear here so you can reapply them later.</Empty></Card>
          ) : (
            <List>{data.stashes.map((s) => {
              const branchMatch = /^(?:WIP on|On) ([^:]+): /.exec(s.message);
              const cleanMsg = s.message.replace(/^(?:WIP on|On) [^:]+: /, "") || "Work in progress";
              return (
                <div class="git-row" key={s.index}>
                  <div class="git-row-main">
                    <div class="git-row-title">
                      <Icon name="stash" size={15} class="faint" />
                      <span>{cleanMsg}</span>
                    </div>
                    <div class="git-row-sub">
                      <span class="git-sha">stash@{"{"}{s.index}{"}"}</span>
                      {branchMatch?.[1] && <span>on <code class="mono">{branchMatch[1]}</code></span>}
                      <span>· {ago(s.at)}</span>
                    </div>
                  </div>
                  <div class="git-row-actions">
                    <Button sm disabled={!!busy} onClick={() => act("Apply", "apply", s.index)}>Apply</Button>
                    <Button sm ghost disabled={!!busy || s.index !== 0} title={s.index !== 0 ? "Pop works on the newest stash; apply this one then drop it" : ""} onClick={() => act("Pop", "pop")}>Pop</Button>
                    <IconButton icon="trash" label={`Drop stash ${s.index}`} class="btn-danger" disabled={!!busy}
                      onClick={async () => { if (confirm("Drop this stash? Its changes are lost.")) await act("Drop", "drop", s.index); }} />
                  </div>
                </div>
              );
            })}</List>
          )}
        </Section>
      )}
    </div>
  );
}
