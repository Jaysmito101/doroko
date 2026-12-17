import { useState } from "preact/hooks";
import { ago, rpc, toast, useLoad } from "./api.ts";
import { ConflictResolver } from "./conflicts.tsx";
import { DiffView } from "./diff.tsx";
import { ImageDiff } from "./imagediff.tsx";
import { FileViewer } from "./files.tsx";
import { go, type Route } from "./router.ts";
import { type Run, type Status, dirOf, isImage } from "./wstypes.ts";
import { Button, ErrorBox, Header, Spinner } from "./ui.tsx";

type Show = { hash: string; author: string; at: number; parents: string[]; refs: string; message: string };

/** The right-hand pane: a file, a diff, a commit, or the conflict resolver, chosen by ?view=. */
export function Viewer({ devId, wsId, base, tab, route, status, run, busy, reload }: {
  devId: string; wsId: string; base: string[]; tab: string; route: Route; status: Status | null; run: Run; busy: string; reload: () => void;
}) {
  const view = route.q.get("view")!, path = route.q.get("path") ?? "", mode = route.q.get("mode") ?? "working", hash = route.q.get("hash") ?? "";
  const keep = { g: route.q.get("g") ?? undefined, dir: route.q.get("dir") ?? undefined };
  const close = () => go([...base, tab], tab === "files" ? { dir: keep.dir } : { g: keep.g });

  if (view === "file") return <FileViewer devId={devId} wsId={wsId} base={base} path={path} status={status} line={Number(route.q.get("line")) || undefined} route={route} onClose={close} />;
  if (view === "conflict") return <ConflictResolver devId={devId} wsId={wsId} path={path} onClose={close} onDone={() => { reload(); close(); }} />;
  return <DiffPane key={[view, path, mode, hash].join("|")} {...{ devId, wsId, base, view, path, mode, hash, status, run, busy, close, reload }} />;
}

function DiffPane({ devId, wsId, base, view, path, mode, hash, status, run, busy, close, reload }: {
  devId: string; wsId: string; base: string[]; view: string; path: string; mode: string; hash: string; status: Status | null; run: Run; busy: string; close: () => void; reload: () => void;
}) {
  const commit = view === "commit";
  const diff = useLoad(async () => {
    const params: Record<string, unknown> = { ws: wsId, mode: commit ? "commit" : mode };
    if (commit) params.commit = hash;
    if (path) params.path = path;
    return rpc<{ diff: string; truncated: boolean }>(devId, "git.diff", params);
  }, [view, path, mode, hash], 0, commit ? undefined : (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev !== "chat");
  const info = useLoad(async () => (commit ? rpc<Show>(devId, "git.show", { ws: wsId, commit: hash }) : null), [view, hash]);
  const [full, setFull] = useState(false);
  const isHead = !!status && status.oid.length > 0 && hash.startsWith(status.oid.slice(0, 7));

  const after = async (label: string, method: string, params: Record<string, unknown>, confirmMsg?: string) => {
    if (confirmMsg && !confirm(confirmMsg)) return;
    const r = await run(label, method, params);
    if (r) { reload(); if (r.conflicts) go([...base, "git"], { g: "changes" }); }
  };
  const title = commit ? `Commit ${hash.slice(0, 7)}` : path || "Diff";
  const sub = !commit ? (mode === "staged" ? "Staged changes" : "Unstaged changes") : info.data?.author ? `${info.data.author} · ${ago(info.data.at)}` : undefined;
  const msg = info.data?.message ?? "";
  const [head, ...rest] = msg.split("\n");

  return (
    <div class="viewer">
      <Header title={title} sub={sub} onBack={close}>
        {!commit && mode === "working" && path && (
          <Button sm danger onClick={async () => {
            if (!confirm(`Discard unstaged changes to ${path}? This cannot be undone.`)) return;
            try { await rpc(devId, "git.discard", { ws: wsId, paths: [path] }); toast("Changes discarded"); reload(); close(); }
            catch (e) { toast((e as Error).message, true); }
          }}>Discard</Button>
        )}
      </Header>
      <div class="viewbody">
        {commit && info.data && (
          <div class="commitmeta">
            <div class="commitmsg"><b>{head}</b>{rest.join("\n").trim() && <pre class={full ? "" : "clamp"} onClick={() => setFull(!full)}>{rest.join("\n").trim()}</pre>}</div>
            <div class="faint xs mono">{info.data.hash}{info.data.parents.length > 1 ? " · merge commit" : ""}</div>
            <div class="commitactions">
              <Button sm disabled={!!busy || info.data.parents.length > 1} onClick={() => after("Revert", "git.revert", { commit: hash }, "Create a new commit that undoes this one?")}>Revert</Button>
              <Button sm disabled={!!busy || info.data.parents.length > 1 || isHead} onClick={() => after("Cherry-pick", "git.cherrypick", { commit: hash }, "Apply this commit's changes onto the current branch?")}>Cherry-pick</Button>
              <Button sm disabled={!!busy} onClick={() => after("Check out", "git.checkout", { branch: hash, detach: true }, "Check out this commit (detached HEAD)? Switch back to a branch afterwards.")}>Check out</Button>
              <Button sm disabled={!!busy} onClick={() => { const n = prompt("Tag name for this commit:"); if (n?.trim()) void after("Tag", "git.tag.create", { name: n.trim(), commit: hash }); }}>Tag</Button>
              <Button sm disabled={!!busy} onClick={() => { const n = prompt("Name for a new branch starting at this commit (it will be checked out):"); if (n?.trim()) void after("Branch", "git.branch.create", { name: n.trim(), from: hash }); }}>Branch here</Button>
              {isHead && <Button sm disabled={!!busy} onClick={() => after("Undo commit", "git.undo", {}, "Undo this commit? Its changes stay staged so nothing is lost.")}>Undo</Button>}
            </div>
          </div>
        )}
        {!commit && path && isImage(path) && <ImageDiff devId={devId} wsId={wsId} path={path} mode={mode} />}
        {(diff.error || info.error) && <ErrorBox msg={(diff.error || info.error)!} />}
        {diff.loading && !diff.data && <Spinner />}
        {diff.data && (
          <DiffView diff={diff.data.diff} truncated={diff.data.truncated}
            extra={commit ? (f) => (isImage(f.path) ? <ImageDiff devId={devId} wsId={wsId} path={f.path} mode="commit" commit={hash} /> : null) : undefined}
            onOpenFile={(p) => go([...base, "files"], { view: "file", path: p, dir: dirOf(p) })} />
        )}
      </div>
    </div>
  );
}
