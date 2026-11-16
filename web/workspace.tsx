import { useEffect, useState } from "preact/hooks";
import { ago, fmtSize, rpc, toast, useLoad } from "./api.ts";
import { CodeView, type FileContent } from "./code.tsx";
import { AgentPanel } from "./agent.tsx";
import { DiffView } from "./diff.tsx";
import { go, href, type Route } from "./router.ts";
import { ErrorBox, Header, Spinner } from "./ui.tsx";

type Entry = { path: string; index: string; worktree: string; orig?: string; untracked?: boolean; conflict?: boolean };
type Status = { branch: string; oid: string; upstream: string; ahead: number; behind: number; entries: Entry[] };
type Commit = { hash: string; author: string; at: number; subject: string; refs: string };
type Branch = { name: string; current: boolean; upstream: string; oid: string; remote: boolean };

const TABS = [["changes", "Changes"], ["files", "Files"], ["history", "History"], ["branches", "Branches"], ["agent", "Agent"]] as const;
const LETTER: Record<string, string> = { M: "M", A: "A", D: "D", R: "R", C: "C", T: "T", U: "!", "?": "?" };

export function WorkspacePage({ devId, wsId, tab, route }: { devId: string; wsId: string; tab: string; route: Route }) {
  const base = ["d", devId, "w", wsId];
  const view = route.q.get("view"); // diff | file | commit
  const st = useLoad(() => rpc<Status>(devId, "git.status", { ws: wsId }), [devId, wsId], 8000);
  const [busy, setBusy] = useState("");
  useEffect(() => { document.querySelector(".tab.on")?.scrollIntoView({ inline: "center", block: "nearest" }); }, [tab]);

  const run = async (label: string, method: string, params: Record<string, unknown> = {}) => {
    setBusy(label);
    try {
      const r: any = await rpc(devId, method, { ws: wsId, ...params });
      toast(label + " ✓" + (r?.output ? ": " + String(r.output).split("\n")[0]!.slice(0, 80) : ""));
    } catch (e) { toast((e as Error).message, true); }
    setBusy("");
    st.reload();
  };

  const isGit = !st.error?.includes("not a git repository");
  const s = st.data;
  const sub = s ? `${s.branch === "(detached)" ? "detached @ " + s.oid.slice(0, 7) : s.branch}${s.upstream ? ` · ↑${s.ahead} ↓${s.behind}` : ""}` : "";

  return (
    <>
      <div class={view ? "m-hide" : ""}>
        <Header title="Workspace" sub={sub} onBack={() => go(["d", devId])}>
          {isGit && <>
            <button class="sm" disabled={!!busy} onClick={() => run("Fetch", "git.fetch")}>Fetch</button>
            <button class="sm" disabled={!!busy || !s?.behind} onClick={() => run("Pull", "git.pull")}>Pull{s?.behind ? ` ${s.behind}` : ""}</button>
            <button class="sm" disabled={!!busy || !s?.ahead} onClick={() => run("Push", "git.push")}>Push{s?.ahead ? ` ${s.ahead}` : ""}</button>
          </>}
        </Header>
        <nav class="tabs" role="tablist">
          {TABS.filter(([t]) => isGit || t === "files" || t === "agent").map(([t, label]) => (
            <a role="tab" aria-selected={tab === t} class={"tab" + (tab === t ? " on" : "")} href={href([...base, t])} key={t}>
              {label}{t === "changes" && s?.entries.length ? <span class="count">{s.entries.length}</span> : null}
            </a>
          ))}
        </nav>
      </div>

      <div class={"ws" + (view ? " has-view" : "")}>
        <section class="pane-list">
          {tab === "changes" && (st.error && isGit ? <ErrorBox msg={st.error} retry={st.reload} /> :
            <Changes devId={devId} wsId={wsId} base={base} status={s} loading={st.loading} run={run} busy={busy} route={route} />)}
          {tab === "files" && <Files devId={devId} wsId={wsId} base={base} route={route} />}
          {tab === "history" && <History devId={devId} wsId={wsId} base={base} route={route} />}
          {tab === "agent" && <AgentPanel devId={devId} wsId={wsId} />}
          {tab === "branches" && <Branches devId={devId} base={base} wsId={wsId} run={run} busy={busy} />}
        </section>
        <section class="pane-view">
          {view ? <Viewer devId={devId} wsId={wsId} base={base} tab={tab} route={route} /> : (
            <div class="placeholder mute">Select a file, change or commit to view it here.</div>
          )}
        </section>
      </div>
    </>
  );
}

// ---------------- changes ----------------
function Changes({ devId, wsId, base, status, loading, run, busy, route }: {
  devId: string; wsId: string; base: string[]; status: Status | null; loading: boolean; busy: string; route: Route;
  run: (label: string, method: string, params?: Record<string, unknown>) => Promise<void>;
}) {
  const [msg, setMsg] = useState("");
  const stashes = useLoad(() => rpc<{ count: number }>(devId, "git.stash", { ws: wsId, action: "count" }), [devId, wsId]);
  if (!status) return loading ? <Spinner /> : null;
  const staged = status.entries.filter((e) => !e.untracked && !e.conflict && e.index !== ".");
  const unstaged = status.entries.filter((e) => !e.untracked && !e.conflict && e.worktree !== ".");
  const untracked = status.entries.filter((e) => e.untracked);
  const conflicts = status.entries.filter((e) => e.conflict);
  const cur = route.q.get("path"), curMode = route.q.get("mode");

  const open = (e: Entry, mode: "staged" | "working") => go([...base, "changes"], { view: "diff", mode, path: e.path });
  const Row = ({ e, mode, letter, staged }: { e: Entry; mode: "staged" | "working"; letter: string; staged: boolean }) => (
    <div class={"fileRow" + (cur === e.path && curMode === mode ? " sel" : "")}>
      <button class="check" aria-label={staged ? "Unstage" : "Stage"} disabled={!!busy}
        onClick={() => run(staged ? "Unstage" : "Stage", staged ? "git.unstage" : "git.stage", { paths: [e.path] })}>{staged ? "✓" : ""}</button>
      <button class="fileMain" onClick={() => open(e, mode)}>
        <span class={"badge st-" + letter}>{LETTER[letter] ?? letter}</span>
        <span class="fpath">{e.path}</span>
      </button>
    </div>
  );
  const Group = ({ title, rows, action }: { title: string; rows: any; action?: any }) => (
    <div class="group"><div class="grouphead"><strong>{title}</strong>{action}</div>{rows}</div>
  );

  const clean = !status.entries.length;
  return (
    <div>
      {clean && <div class="card empty"><p>Working tree clean ✨</p></div>}
      {conflicts.length > 0 && <Group title={`Conflicts (${conflicts.length})`} rows={conflicts.map((e) => (
        <div class="fileRow" key={e.path}><button class="fileMain" onClick={() => open(e, "working")}><span class="badge st-U">!</span><span class="fpath">{e.path}</span></button></div>))} />}
      {staged.length > 0 && <Group title={`Staged (${staged.length})`}
        action={<button class="sm" disabled={!!busy} onClick={() => run("Unstage all", "git.unstage", { paths: staged.map((e) => e.path).slice(0, 200) })}>Unstage all</button>}
        rows={staged.map((e) => <Row key={"s" + e.path} e={e} mode="staged" letter={e.index} staged />)} />}
      {unstaged.length > 0 && <Group title={`Changes (${unstaged.length})`}
        action={<button class="sm" disabled={!!busy} onClick={() => run("Stage all", "git.stage", { paths: [...unstaged, ...untracked].map((e) => e.path).slice(0, 200) })}>Stage all</button>}
        rows={unstaged.map((e) => <Row key={"u" + e.path} e={e} mode="working" letter={e.worktree} staged={false} />)} />}
      {untracked.length > 0 && <Group title={`Untracked (${untracked.length})`}
        rows={untracked.map((e) => <Row key={"?" + e.path} e={e} mode="working" letter="?" staged={false} />)} />}

      {((staged.length + unstaged.length > 0) || !!stashes.data?.count) && <div class="inline" style="margin:8px 0">
        {staged.length + unstaged.length > 0 && <button class="sm" disabled={!!busy} onClick={async () => {
          if (!confirm("Stash all tracked changes (staged and unstaged)? Untracked files stay. You can restore them with Pop stash.")) return;
          await run("Stash", "git.stash", { action: "push" }); stashes.reload();
        }}>Stash changes</button>}
        {!!stashes.data?.count && <button class="sm" disabled={!!busy} onClick={async () => {
          await run("Pop stash", "git.stash", { action: "pop" }); stashes.reload();
        }}>Pop stash ({stashes.data.count})</button>}
      </div>}
      <div class="commitbar">
        <textarea rows={2} placeholder={staged.length ? `Commit message (${staged.length} staged)` : "Stage changes to commit"} value={msg}
          maxLength={4000} onInput={(e) => setMsg((e.target as HTMLTextAreaElement).value)} />
        <button class="primary" disabled={!!busy || !staged.length || !msg.trim()}
          onClick={async () => { await run("Commit", "git.commit", { message: msg }); setMsg(""); }}>Commit</button>
      </div>
    </div>
  );
}

// ---------------- files ----------------
type Tree = { path: string; entries: { name: string; type: "dir" | "file"; size: number }[] };

function Files({ devId, wsId, base, route }: { devId: string; wsId: string; base: string[]; route: Route }) {
  const dir = route.q.get("dir") ?? "";
  const { data, error, loading, reload } = useLoad(() => rpc<Tree>(devId, "fs.tree", { ws: wsId, path: dir }), [devId, wsId, dir]);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<string[] | null>(null);
  const [text, setText] = useState(false); // false = search file names, true = search file contents
  const [lines, setLines] = useState<{ path: string; line: number; text: string }[] | null>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const term = q.trim();
    if (!term || (text && term.length < 2)) { setHits(null); setLines(null); return; }
    const t = setTimeout(async () => {
      try {
        if (text) {
          const r = await rpc<{ hits: { path: string; line: number; text: string }[]; truncated: boolean }>(devId, "git.grep", { ws: wsId, q: term });
          setLines(r.hits); setMore(r.truncated); setHits(null);
        } else { setHits((await rpc<{ results: string[] }>(devId, "fs.find", { ws: wsId, q: term })).results); setLines(null); }
      } catch (e) { toast((e as Error).message, true); }
    }, 300);
    return () => clearTimeout(t);
  }, [q, text, devId, wsId]);
  const parts = dir ? dir.split("/") : [];
  const join = (n: string) => (dir ? dir + "/" + n : n);
  return (
    <div>
      <input type="search" placeholder={text ? "Search inside files (2+ characters)" : "Search files by name"} value={q} autocapitalize="none" autocorrect="off" onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
      <div class="inline" style="margin-bottom:8px">
        <button class={"sm" + (!text ? " primary" : "")} onClick={() => setText(false)}>Names</button>
        <button class={"sm" + (text ? " primary" : "")} onClick={() => setText(true)}>Contents</button>
      </div>
      {lines && <div class="list">
        {lines.map((h, i) => (
          <a class="item" key={i} href={href([...base, "files"], { view: "file", path: h.path, dir: h.path.includes("/") ? h.path.slice(0, h.path.lastIndexOf("/")) : undefined })}>
            <div style="min-width:0;width:100%">
              <div class="mono small">{h.path}:{h.line}</div>
              <div class="mute small clip">{h.text.trim()}</div>
            </div>
          </a>))}
        {lines.length === 0 && <p class="mute pad">No matches.</p>}
        {more && <p class="mute small pad">Showing the first 200 matches.</p>}
      </div>}
      {hits && <div class="list">
        {hits.map((p) => (
          <a class="item" key={p} href={href([...base, "files"], { view: "file", path: p, dir: p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : undefined })}>
            <span class="mono small">{p}</span>
          </a>))}
        {hits.length === 0 && <p class="mute pad">No matches.</p>}
      </div>}
      {!hits && !lines && <><div class="crumbs">
        <a href={href([...base, "files"])}>root</a>
        {parts.map((p, i) => <span key={i}> / <a href={href([...base, "files"], { dir: parts.slice(0, i + 1).join("/") })}>{p}</a></span>)}
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data && <Spinner />}
      <div class="list">
        {data?.entries.map((e) => e.type === "dir" ? (
          <a class="row item" key={e.name} href={href([...base, "files"], { dir: join(e.name) })}><span>📁 {e.name}</span><span class="chev">›</span></a>
        ) : (
          <a class={"row item" + (route.q.get("path") === join(e.name) ? " sel" : "")} key={e.name}
            href={href([...base, "files"], { dir: dir || undefined, view: "file", path: join(e.name) })}>
            <span>📄 {e.name}</span><span class="mute small">{fmtSize(e.size)}</span>
          </a>
        ))}
        {data?.entries.length === 0 && <p class="mute pad">Empty folder.</p>}
      </div></>}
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
    <div>
      {first.error && <ErrorBox msg={first.error} retry={first.reload} />}
      {first.loading && !first.data && <Spinner />}
      <div class="list">
        {all.map((c) => (
          <a class={"item commit" + (cur === c.hash ? " sel" : "")} key={c.hash} href={href([...base, "history"], { view: "commit", hash: c.hash })}>
            <div class="csub">{c.subject}</div>
            <div class="mute small">{c.author} · {ago(c.at)} · <span class="mono">{c.hash.slice(0, 7)}</span></div>
            {c.refs && <div class="refs">{c.refs.split(", ").map((r) => <span class="badge ref" key={r}>{r.replace("HEAD -> ", "")}</span>)}</div>}
          </a>
        ))}
      </div>
      {first.data && more && first.data.length >= 30 && <button class="block" onClick={loadMore}>Load more</button>}
    </div>
  );
}

// ---------------- branches ----------------
function Branches({ devId, wsId, run, busy }: { devId: string; wsId: string; base: string[]; busy: string; run: (l: string, m: string, p?: Record<string, unknown>) => Promise<void> }) {
  const { data, error, loading, reload } = useLoad(() => rpc<Branch[]>(devId, "git.branches", { ws: wsId }), [devId, wsId], 10000);
  const [name, setName] = useState("");
  const local = data?.filter((b) => !b.remote) ?? [], remote = data?.filter((b) => b.remote) ?? [];
  const checkout = async (b: Branch) => { if (!b.current) { await run("Switch to " + b.name, "git.checkout", { branch: b.name }); reload(); } };
  const create = async () => { await run("Create branch", "git.branch.create", { name: name.trim() }); setName(""); reload(); };
  return (
    <div>
      <div class="inline">
        <input placeholder="New branch name" value={name} autocapitalize="none" autocorrect="off" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        <button class="primary" disabled={!!busy || !name.trim()} onClick={create}>Create</button>
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data && <Spinner />}
      <h3>Local</h3>
      <div class="list">{local.map((b) => (
        <button class={"row item" + (b.current ? " sel" : "")} key={b.name} disabled={!!busy} onClick={() => checkout(b)}>
          <span>{b.current ? "● " : ""}{b.name}</span><span class="mute small">{b.upstream}</span>
        </button>))}</div>
      {remote.length > 0 && <><h3>Remote</h3><div class="list">{remote.map((b) => (
        <div class="row item" key={b.name}><span>{b.name}</span><span class="mute mono small">{b.oid}</span></div>))}</div></>}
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
          <button class="sm danger" onClick={async () => {
            if (!confirm(`Discard unstaged changes to ${path}? This cannot be undone.`)) return;
            try { await rpc(devId, "git.discard", { ws: wsId, paths: [path] }); toast("Changes discarded"); close(); }
            catch (e) { toast((e as Error).message, true); }
          }}>Discard</button>
        )}
      </Header>
      <div class="viewbody">
        {err && <ErrorBox msg={err} />}
        {view === "file" && file.loading && <Spinner />}
        {view !== "file" && diff.loading && <Spinner />}
        {view === "file" && file.data && <CodeView file={file.data} />}
        {view !== "file" && diff.data && (
          <DiffView diff={diff.data.diff} truncated={diff.data.truncated}
            onOpenFile={(p) => go([...base, "files"], { view: "file", path: p, dir: p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : undefined })} />
        )}
      </div>
    </div>
  );
}
