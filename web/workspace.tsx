import { useEffect, useState } from "preact/hooks";
import { AgentPanel } from "./agent.tsx";
import { ago, fmtSize, rpc, toast, useLoad } from "./api.ts";
import { CodeView, type FileContent } from "./code.tsx";
import { DiffView } from "./diff.tsx";
import { Icon } from "./icons.tsx";
import { go, href, type Route } from "./router.ts";
import { Badge, Button, Card, Empty, ErrorBox, FilePath, Header, IconButton, Item, List, Section, Segmented, Spinner, Tabs, type Tone } from "./ui.tsx";

type Entry = { path: string; index: string; worktree: string; orig?: string; untracked?: boolean; conflict?: boolean };
type Status = { branch: string; oid: string; upstream: string; ahead: number; behind: number; hasRemote?: boolean; entries: Entry[] };
type Commit = { hash: string; author: string; at: number; subject: string; refs: string };
type Branch = { name: string; current: boolean; upstream: string; oid: string; remote: boolean };
type Run = (label: string, method: string, params?: Record<string, unknown>) => Promise<void>;

const TABS = [["changes", "Changes"], ["files", "Files"], ["history", "History"], ["branches", "Branches"], ["agent", "Agent"]] as const;
const LETTER: Record<string, [string, Tone]> = { M: ["M", "warn"], A: ["A", "ok"], D: ["D", "danger"], R: ["R", "accent"], C: ["C", "accent"], T: ["T", "warn"], U: ["!", "danger"], "?": ["?", "ok"] };
const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : undefined);

function StatusBadge({ letter }: { letter: string }) {
  const [text, tone] = LETTER[letter] ?? [letter, "neutral" as Tone];
  return <Badge tone={tone} class="st">{text}</Badge>;
}

export function WorkspacePage({ devId, wsId, tab, route }: { devId: string; wsId: string; tab: string; route: Route }) {
  const base = ["d", devId, "w", wsId];
  const view = route.q.get("view"); // diff | file | commit
  const st = useLoad(() => rpc<Status>(devId, "git.status", { ws: wsId }), [devId, wsId], 8000);
  const [busy, setBusy] = useState("");
  useEffect(() => { document.querySelector(".tab[aria-selected=true]")?.scrollIntoView({ inline: "center", block: "nearest" }); }, [tab]);

  const run: Run = async (label, method, params = {}) => {
    setBusy(label);
    try {
      const r: any = await rpc(devId, method, { ws: wsId, ...params });
      toast(label + " done" + (r?.output ? ": " + String(r.output).split("\n")[0]!.slice(0, 80) : ""));
    } catch (e) { toast((e as Error).message, true); }
    setBusy("");
    st.reload();
  };

  const isGit = !st.error?.includes("not a git repository");
  const s = st.data;
  const sub = s ? `${s.branch === "(detached)" ? "detached @ " + s.oid.slice(0, 7) : s.branch}${s.upstream ? ` · ↑${s.ahead} ↓${s.behind}` : ""}` : "";
  const tabs = TABS.filter(([t]) => isGit || t === "files" || t === "agent")
    .map(([id, label]) => ({ id, label, href: href([...base, id]), count: id === "changes" ? s?.entries.length : undefined }));

  return (
    <>
      <div class={view ? "m-hide" : ""}>
        <Header title="Workspace" sub={sub} onBack={() => go(["d", devId])}>
          {isGit && <>
            <Button sm disabled={!!busy} onClick={() => run("Fetch", "git.fetch")}>Fetch</Button>
            <Button sm disabled={!!busy || !s?.behind} onClick={() => run("Pull", "git.pull")}>Pull{s?.behind ? ` ${s.behind}` : ""}</Button>
            {s && !s.upstream && s.branch !== "(detached)"
              ? <Button sm primary disabled={!!busy || s.hasRemote === false} title={s.hasRemote === false ? "No remote is configured for this repository (git remote add origin <url> on the device)" : "Push this new branch and set its upstream"} onClick={() => run("Publish", "git.push")}>Publish</Button>
              : <Button sm disabled={!!busy || !s?.ahead} onClick={() => run("Push", "git.push")}>Push{s?.ahead ? ` ${s.ahead}` : ""}</Button>}
          </>}
        </Header>
        <Tabs items={tabs} current={tab} />
      </div>

      <div class={"ws" + (view ? " has-view" : "")}>
        <section class="pane-list">
          {tab === "changes" && (st.error && isGit ? <ErrorBox msg={st.error} retry={st.reload} /> :
            <Changes devId={devId} wsId={wsId} base={base} status={s} loading={st.loading} run={run} busy={busy} route={route} />)}
          {tab === "files" && <Files devId={devId} wsId={wsId} base={base} route={route} />}
          {tab === "history" && <History devId={devId} wsId={wsId} base={base} route={route} />}
          {tab === "agent" && <AgentPanel devId={devId} wsId={wsId} />}
          {tab === "branches" && <Branches devId={devId} wsId={wsId} run={run} busy={busy} />}
        </section>
        <section class="pane-view">
          {view ? <Viewer devId={devId} wsId={wsId} base={base} tab={tab} route={route} /> : (
            <div class="placeholder">Select a file, change or commit to view it here.</div>
          )}
        </section>
      </div>
    </>
  );
}

// ---------------- changes ----------------
function Changes({ devId, wsId, base, status, loading, run, busy, route }: {
  devId: string; wsId: string; base: string[]; status: Status | null; loading: boolean; busy: string; route: Route; run: Run;
}) {
  const [msg, setMsg] = useState("");
  const stashes = useLoad(() => rpc<{ count: number }>(devId, "git.stash", { ws: wsId, action: "count" }), [devId, wsId]);
  if (!status) return loading ? <Spinner /> : null;
  const staged = status.entries.filter((e) => !e.untracked && !e.conflict && e.index !== ".");
  const unstaged = status.entries.filter((e) => !e.untracked && !e.conflict && e.worktree !== ".");
  const untracked = status.entries.filter((e) => e.untracked);
  const conflicts = status.entries.filter((e) => e.conflict);
  const cur = route.q.get("path"), curMode = route.q.get("mode");
  const tracked = staged.length + unstaged.length;

  const open = (e: Entry, mode: "staged" | "working") => go([...base, "changes"], { view: "diff", mode, path: e.path });
  const row = (e: Entry, mode: "staged" | "working", letter: string, isStaged: boolean, key: string) => (
    <div class={"frow" + (cur === e.path && curMode === mode ? " sel" : "")} key={key}>
      <button type="button" class="check" aria-pressed={isStaged} aria-label={isStaged ? `Unstage ${e.path}` : `Stage ${e.path}`} disabled={!!busy}
        onClick={() => run(isStaged ? "Unstage" : "Stage", isStaged ? "git.unstage" : "git.stage", { paths: [e.path] })}>
        <span class="check-box">{isStaged && <Icon name="check" size={14} />}</span>
      </button>
      <button type="button" class="fmain" onClick={() => open(e, mode)}><StatusBadge letter={letter} /><FilePath path={e.path} /></button>
    </div>
  );
  const group = (title: string, count: number, rows: any, action?: any) => (
    <Section title={`${title} · ${count}`} action={action}><List>{rows}</List></Section>
  );

  return (
    <div class="stack loose">
      {!status.entries.length && <Card><Empty icon="check" title="Working tree clean">Nothing to commit.</Empty></Card>}
      {conflicts.length > 0 && group("Conflicts", conflicts.length, conflicts.map((e) => (
        <div class="frow" key={e.path}><button type="button" class="fmain" onClick={() => open(e, "working")}><StatusBadge letter="U" /><FilePath path={e.path} /></button></div>)))}
      {staged.length > 0 && group("Staged", staged.length, staged.map((e) => row(e, "staged", e.index, true, "s" + e.path)),
        <Button sm ghost disabled={!!busy} onClick={() => run("Unstage all", "git.unstage", { paths: staged.map((e) => e.path).slice(0, 200) })}>Unstage all</Button>)}
      {unstaged.length > 0 && group("Changes", unstaged.length, unstaged.map((e) => row(e, "working", e.worktree, false, "u" + e.path)),
        <Button sm ghost disabled={!!busy} onClick={() => run("Stage all", "git.stage", { paths: [...unstaged, ...untracked].map((e) => e.path).slice(0, 200) })}>Stage all</Button>)}
      {untracked.length > 0 && group("Untracked", untracked.length, untracked.map((e) => row(e, "working", "?", false, "?" + e.path)))}

      {(tracked > 0 || !!stashes.data?.count) && (
        <div class="cluster">
          {tracked > 0 && <Button sm icon="stash" disabled={!!busy} onClick={async () => {
            if (!confirm("Stash all tracked changes (staged and unstaged)? Untracked files stay. You can restore them with Pop stash.")) return;
            await run("Stash", "git.stash", { action: "push" }); stashes.reload();
          }}>Stash changes</Button>}
          {!!stashes.data?.count && <Button sm disabled={!!busy} onClick={async () => {
            await run("Pop stash", "git.stash", { action: "pop" }); stashes.reload();
          }}>Pop stash ({stashes.data.count})</Button>}
        </div>
      )}

      <div class="commitbar">
        <textarea rows={2} aria-label="Commit message" placeholder={staged.length ? `Commit message (${staged.length} staged)` : "Stage changes to commit"} value={msg}
          maxLength={4000} onInput={(e) => setMsg((e.target as HTMLTextAreaElement).value)} />
        <Button primary disabled={!!busy || !staged.length || !msg.trim()}
          onClick={async () => { await run("Commit", "git.commit", { message: msg }); setMsg(""); }}>Commit</Button>
      </div>
    </div>
  );
}

// ---------------- files ----------------
type Tree = { path: string; entries: { name: string; type: "dir" | "file"; size: number }[] };
type Hit = { path: string; line: number; text: string };

function Files({ devId, wsId, base, route }: { devId: string; wsId: string; base: string[]; route: Route }) {
  const dir = route.q.get("dir") ?? "";
  const { data, error, loading, reload } = useLoad(() => rpc<Tree>(devId, "fs.tree", { ws: wsId, path: dir }), [devId, wsId, dir]);
  const [q, setQ] = useState("");
  const [mode, setMode] = useState<"names" | "text">("names");
  const [names, setNames] = useState<string[] | null>(null);
  const [lines, setLines] = useState<Hit[] | null>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const term = q.trim();
    if (!term || (mode === "text" && term.length < 2)) { setNames(null); setLines(null); return; }
    const t = setTimeout(async () => {
      try {
        if (mode === "text") {
          const r = await rpc<{ hits: Hit[]; truncated: boolean }>(devId, "git.grep", { ws: wsId, q: term });
          setLines(r.hits); setMore(r.truncated); setNames(null);
        } else { setNames((await rpc<{ results: string[] }>(devId, "fs.find", { ws: wsId, q: term })).results); setLines(null); }
      } catch (e) { toast((e as Error).message, true); }
    }, 300);
    return () => clearTimeout(t);
  }, [q, mode, devId, wsId]);

  const parts = dir ? dir.split("/") : [];
  const join = (n: string) => (dir ? dir + "/" + n : n);
  const fileHref = (p: string) => href([...base, "files"], { view: "file", path: p, dir: dirOf(p) });
  const searching = !!names || !!lines;
  return (
    <div class="stack">
      <input type="search" aria-label="Search" placeholder={mode === "text" ? "Search inside files (2+ characters)" : "Search files by name"} value={q}
        autocapitalize="none" autocorrect="off" onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
      <Segmented label="Search mode" value={mode} onChange={setMode} options={[["names", "Names"], ["text", "Contents"]]} />
      {lines && <List>
        {lines.map((h, i) => (
          <Item key={i} href={fileHref(h.path)} col>
            <div class="mono small">{h.path}:{h.line}</div>
            <div class="item-sub truncate">{h.text.trim()}</div>
          </Item>))}
        {lines.length === 0 && <p class="faint small pad">No matches.</p>}
        {more && <p class="faint xs pad">Showing the first 200 matches.</p>}
      </List>}
      {names && <List>
        {names.map((p) => <Item key={p} href={fileHref(p)}><FilePath path={p} /></Item>)}
        {names.length === 0 && <p class="faint small pad">No matches.</p>}
      </List>}
      {!searching && <>
        <nav class="cluster small faint" aria-label="Breadcrumb">
          <a class="btn-link" href={href([...base, "files"])}>root</a>
          {parts.map((p, i) => <span key={i}>/ <a class="btn-link" href={href([...base, "files"], { dir: parts.slice(0, i + 1).join("/") })}>{p}</a></span>)}
        </nav>
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}
        <List>
          {data?.entries.map((e) => e.type === "dir" ? (
            <Item key={e.name} href={href([...base, "files"], { dir: join(e.name) })}>
              <span class="item-lead"><Icon name="folder" size={16} />{e.name}</span><Icon name="chevron-right" size={16} class="faint" />
            </Item>
          ) : (
            <Item key={e.name} selected={route.q.get("path") === join(e.name)} href={href([...base, "files"], { dir: dir || undefined, view: "file", path: join(e.name) })}>
              <span class="item-lead"><Icon name="file" size={16} />{e.name}</span><span class="item-end">{fmtSize(e.size)}</span>
            </Item>
          ))}
          {data?.entries.length === 0 && <p class="faint small pad">Empty folder.</p>}
        </List>
      </>}
    </div>
  );
}

// ---------------- history ----------------
function History({ devId, wsId, base, route }: { devId: string; wsId: string; base: string[]; route: Route }) {
  const [extra, setExtra] = useState<Commit[]>([]);
  const [more, setMore] = useState(true);
  const first = useLoad(() => rpc<Commit[]>(devId, "git.log", { ws: wsId, limit: 30 }), [devId, wsId]);
  const all = [...(first.data ?? []), ...extra];
  const loadMore = async () => {
    try {
      const r = await rpc<Commit[]>(devId, "git.log", { ws: wsId, limit: 30, skip: all.length });
      setExtra([...extra, ...r]); if (r.length < 30) setMore(false);
    } catch (e) { toast((e as Error).message, true); }
  };
  const cur = route.q.get("hash");
  return (
    <div class="stack">
      {first.error && <ErrorBox msg={first.error} retry={first.reload} />}
      {first.loading && !first.data && <Spinner />}
      <List>
        {all.map((c) => (
          <Item col key={c.hash} selected={cur === c.hash} href={href([...base, "history"], { view: "commit", hash: c.hash })}>
            <div class="item-title">{c.subject}</div>
            <div class="item-sub">{c.author} · {ago(c.at)} · <span class="mono">{c.hash.slice(0, 7)}</span></div>
            {c.refs && <div class="cluster">{c.refs.split(", ").map((r) => <Badge tone="accent" mono key={r}>{r.replace("HEAD -> ", "")}</Badge>)}</div>}
          </Item>
        ))}
      </List>
      {first.data && more && first.data.length >= 30 && <Button block onClick={loadMore}>Load more</Button>}
    </div>
  );
}

// ---------------- branches ----------------
function Branches({ devId, wsId, run, busy }: { devId: string; wsId: string; busy: string; run: Run }) {
  const { data, error, loading, reload } = useLoad(() => rpc<Branch[]>(devId, "git.branches", { ws: wsId }), [devId, wsId], 10000);
  const [name, setName] = useState("");
  const local = data?.filter((b) => !b.remote) ?? [], remote = data?.filter((b) => b.remote) ?? [];
  const checkout = async (b: Branch) => { if (!b.current) { await run("Switch to " + b.name, "git.checkout", { branch: b.name }); reload(); } };
  const merge = async (b: Branch) => {
    const cur = local.find((x) => x.current)?.name ?? "the current branch";
    if (!confirm(`Merge "${b.name}" into "${cur}"? (Fast-forward only: nothing is merged if the branches have diverged.)`)) return;
    await run("Merge", "git.merge", { name: b.name }); reload();
  };
  const remove = async (b: Branch) => {
    if (!confirm(`Delete branch "${b.name}"? Only fully merged branches can be deleted; git refuses otherwise.`)) return;
    await run("Delete branch", "git.branch.delete", { name: b.name }); reload();
  };
  const create = async () => { await run("Create branch", "git.branch.create", { name: name.trim() }); setName(""); reload(); };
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
            <Button sm disabled={!!busy} onClick={() => merge(b)}>Merge</Button>
            <IconButton icon="trash" label={`Delete ${b.name}`} disabled={!!busy} onClick={() => remove(b)} />
          </>}
        </div>))}</List>
        <p class="faint xs">Merge is fast-forward only into <b>{local.find((b) => b.current)?.name ?? "the current branch"}</b>. Delete only works for fully merged branches.</p></Section>
      {remote.length > 0 && <Section title="Remote"><List>{remote.map((b) => (
        <Item key={b.name}><span class="item-lead"><Icon name="branch" size={16} />{b.name}</span><span class="item-end mono">{b.oid}</span></Item>))}</List></Section>}
    </div>
  );
}

// ---------------- viewer ----------------
function Viewer({ devId, wsId, base, tab, route }: { devId: string; wsId: string; base: string[]; tab: string; route: Route }) {
  const view = route.q.get("view")!, path = route.q.get("path") ?? "", mode = route.q.get("mode") ?? "working", hash = route.q.get("hash") ?? "";
  const close = () => go([...base, tab], tab === "files" ? { dir: route.q.get("dir") ?? undefined } : undefined);
  const key = [view, path, mode, hash].join("|");

  const diff = useLoad(async () => {
    if (view === "file") return null;
    const params: Record<string, unknown> = { ws: wsId, mode: view === "commit" ? "commit" : mode };
    if (view === "commit") params.commit = hash;
    if (path) params.path = path;
    return rpc<{ diff: string; truncated: boolean }>(devId, "git.diff", params);
  }, [key]);
  const file = useLoad(async () => (view === "file" ? rpc<FileContent>(devId, "fs.read", { ws: wsId, path }) : null), [key]);

  const title = view === "commit" ? `Commit ${hash.slice(0, 7)}` : path || "Diff";
  const sub = view === "diff" ? (mode === "staged" ? "Staged changes" : "Unstaged changes") : undefined;
  const err = view === "file" ? file.error : diff.error;
  return (
    <div class="viewer">
      <Header title={title} sub={sub} onBack={close}>
        {view === "diff" && mode === "working" && path && (
          <Button sm danger onClick={async () => {
            if (!confirm(`Discard unstaged changes to ${path}? This cannot be undone.`)) return;
            try { await rpc(devId, "git.discard", { ws: wsId, paths: [path] }); toast("Changes discarded"); close(); }
            catch (e) { toast((e as Error).message, true); }
          }}>Discard</Button>
        )}
      </Header>
      <div class="viewbody">
        {err && <ErrorBox msg={err} />}
        {view === "file" && file.loading && <Spinner />}
        {view !== "file" && diff.loading && <Spinner />}
        {view === "file" && file.data && <CodeView file={file.data} />}
        {view !== "file" && diff.data && (
          <DiffView diff={diff.data.diff} truncated={diff.data.truncated}
            onOpenFile={(p) => go([...base, "files"], { view: "file", path: p, dir: dirOf(p) })} />
        )}
      </div>
    </div>
  );
}
