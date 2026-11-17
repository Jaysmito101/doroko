import { useEffect, useMemo, useState } from "preact/hooks";
import { fmtSize, rpc, toast, useLoad } from "./api.ts";
import { loadRawImage } from "./rawimage.ts";
import { CodeView, type FileContent } from "./code.tsx";
import { Icon } from "./icons.tsx";
import { type Route, go, href } from "./router.ts";
import { type Entry, type Status, dirOf, isImage, letterOf } from "./wstypes.ts";
import { WorkspaceImage } from "./chat/image.tsx";
import { Markdown } from "./chat/Markdown.tsx";
import { localizeImages, localizeLinks } from "./chat/markdown.ts";
import { useFlag } from "./prefs.ts";
import { Badge, Button, ErrorBox, FilePath, Header, IconButton, Item, List, Notice, Segmented, Spinner, type Tone } from "./ui.tsx";

const LETTER: Record<string, [string, Tone]> = { M: ["M", "warn"], A: ["A", "ok"], D: ["D", "danger"], R: ["R", "accent"], C: ["C", "accent"], T: ["T", "warn"], U: ["!", "danger"], "?": ["?", "ok"] };
export function StatusBadge({ letter }: { letter: string }) {
  const [text, tone] = LETTER[letter] ?? [letter, "neutral" as Tone];
  return <Badge tone={tone} class="st">{text}</Badge>;
}

type Tree = { path: string; entries: { name: string; type: "dir" | "file"; size: number }[]; total?: number };
type Hit = { path: string; line: number; text: string };

/**
 * The primary workspace view: the files as they are right now. Changed files carry their git state (M / A / ? / !) and folders
 * that contain changes get a dot, so "what is the current state of this project" is answered at a glance. Refreshes by itself.
 */
export function FilesTab({ devId, wsId, base, route, status }: { devId: string; wsId: string; base: string[]; route: Route; status: Status | null }) {
  const dir = route.q.get("dir") ?? "";
  const { data, error, loading, reload } = useLoad(() => rpc<Tree>(devId, "fs.tree", { ws: wsId, path: dir }), [devId, wsId, dir], 10_000, (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "fs");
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
        } else { const r = await rpc<{ results: string[]; capped?: boolean }>(devId, "fs.find", { ws: wsId, q: term }); setNames(r.results); setMore(!!r.capped); setLines(null); }
      } catch (e) { toast((e as Error).message, true); }
    }, 300);
    return () => clearTimeout(t);
  }, [q, mode, devId, wsId]);

  const changed = useMemo(() => new Map((status?.entries ?? []).map((e: Entry) => [e.path, letterOf(e)])), [status]);
  const dirty = (dirPath: string) => (status?.entries ?? []).some((e) => e.path.startsWith(dirPath + "/"));
  const parts = dir ? dir.split("/") : [];
  const join = (n: string) => (dir ? dir + "/" + n : n);
  const fileHref = (p: string, line?: number) => href([...base, "files"], { view: "file", path: p, dir: dirOf(p), line: line ? String(line) : undefined });
  const searching = !!names || !!lines;
  const nChanged = status?.entries.length ?? 0;

  return (
    <div class="stack">
      <input type="search" aria-label="Search" placeholder={mode === "text" ? "Search inside files (2+ characters)" : "Search files by name"} value={q}
        autocapitalize="none" autocorrect="off" onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
      <Segmented label="Search mode" value={mode} onChange={setMode} options={[["names", "Names"], ["text", "Contents"]]} />
      {lines && <List>
        {lines.map((h, i) => (
          <Item key={i} href={fileHref(h.path, h.line)} col>
            <div class="mono small">{h.path}:{h.line}</div>
            <div class="item-sub truncate">{h.text.trim()}</div>
          </Item>))}
        {lines.length === 0 && <p class="faint small pad">No matches.</p>}
        {more && <p class="faint xs pad">Showing the first 200 matches.</p>}
      </List>}
      {names && <List>
        {names.map((p) => <Item key={p} href={fileHref(p)}><FilePath path={p} /></Item>)}
        {names.length === 0 && <p class="faint small pad">No matches.</p>}
        {more && names.length > 0 && <p class="faint xs pad">Showing the first {names.length} matches (large folders are searched only partly). Type more of the name to narrow it down.</p>}
      </List>}
      {!searching && <>
        <nav class="crumbs small faint" aria-label="Breadcrumb">
          <a class="btn-link" href={href([...base, "files"])}>root</a>
          {parts.map((p, i) => <span key={i} class="crumb">/ <a class="btn-link" href={href([...base, "files"], { dir: parts.slice(0, i + 1).join("/") })}>{p}</a></span>)}
          {nChanged > 0 && <a class="btn-link" href={href([...base, "git"], { g: "changes" })}>{nChanged} changed file{nChanged === 1 ? "" : "s"} in Git</a>}
        </nav>
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}
        <List>
          {data?.entries.map((e) => {
            const path = join(e.name);
            if (e.type === "dir") return (
              <Item key={e.name} href={href([...base, "files"], { dir: path })}>
                <span class="item-lead"><Icon name="folder" size={16} />{e.name}{dirty(path) && <span class="dirty-dot" title="Contains changes" />}</span>
                <Icon name="chevron-right" size={16} class="faint" />
              </Item>
            );
            const letter = changed.get(path);
            return (
              <Item key={e.name} selected={route.q.get("path") === path} href={href([...base, "files"], { dir: dir || undefined, view: "file", path })}>
                <span class="item-lead"><Icon name={isImage(e.name) ? "image" : "file"} size={16} /><span class="truncate">{e.name}</span></span>
                <span class="item-end">{letter && <StatusBadge letter={letter} />}{fmtSize(e.size)}</span>
              </Item>
            );
          })}
          {data?.entries.length === 0 && <p class="faint small pad">Empty folder.</p>}
          {data?.total !== undefined && data.total > data.entries.length && <p class="faint small pad">Showing the first {data.entries.length.toLocaleString()} of {data.total.toLocaleString()} entries. Use search to find the rest.</p>}
        </List>
      </>}
    </div>
  );
}

type Raw = { path: string; mime: string; size: number; tooLarge: boolean; data: string };

/** An image from the device, shown on a checkerboard so transparency is visible. Click to toggle between fitting and actual size. */
function ImageView({ devId, wsId, path }: { devId: string; wsId: string; path: string }) {
  const { data, error, loading } = useLoad(() => loadRawImage(devId, wsId, path), [devId, wsId, path]);
  const [fit, setFit] = useState(true);
  const [dim, setDim] = useState("");
  useEffect(() => { setFit(true); setDim(""); }, [path]);
  if (error) return <ErrorBox msg={error} />;
  if (loading || !data) return <Spinner />;
  if (data.tooLarge) return <div class="pad"><Notice tone="warn">This image is {fmtSize(data.size)}, too large to preview here (the limit is {fmtSize(24 * 1024 * 1024)}). It is still available on the device.</Notice></div>;
  const src = `data:${data.mime};base64,${data.data}`;
  return (
    <div>
      <div class="imgmeta">
        <span>{data.mime.replace("image/", "").toUpperCase()}</span>{dim && <span>{dim}</span>}<span>{fmtSize(data.size)}</span>
        <Button sm ghost onClick={() => setFit(!fit)}>{fit ? "Actual size" : "Fit to screen"}</Button>
        <a class="btn btn-sm btn-ghost" href={src} download={path.split("/").pop()}>Download</a>
      </div>
      <div class="imgwrap">
        <img src={src} alt={path} class={fit ? "fit" : "actual"} onClick={() => setFit(!fit)}
          onLoad={(e) => { const i = e.currentTarget as HTMLImageElement; setDim(`${i.naturalWidth} × ${i.naturalHeight}`); }} />
      </div>
    </div>
  );
}

/** One file: text with line numbers, an image preview, or a note for other binary files. Shortcuts to its diff and its history. */
export function FileViewer({ devId, wsId, base, path, status, line, onClose }: { devId: string; wsId: string; base: string[]; path: string; status: Status | null; line?: number; onClose: () => void }) {
  const img = isImage(path);
  const text = useLoad(async () => (img ? null : rpc<FileContent>(devId, "fs.read", { ws: wsId, path })), [devId, wsId, path], 0, (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "fs");
  const entry = status?.entries.find((e) => e.path === path);
  const name = path.split("/").pop() ?? path;
  const isMd = /\.(md|markdown)$/i.test(path);
  const [preview, setPreview] = useFlag("mdPreview", true); // remembered: most people want the rendered README
  const showPreview = isMd && preview && !line; // a link to a specific line means the source
  // Tapping a line number puts it in the address (replacing the entry, so Back is not filled with clicks): a link to that line.
  const selectLine = (n: number) => {
    const [pathPart, query = ""] = location.hash.split("?");
    const q = new URLSearchParams(query);
    if (n) q.set("line", String(n)); else q.delete("line");
    history.replaceState(null, "", location.pathname + location.search + pathPart + (q.toString() ? "?" + q.toString() : ""));
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  };
  const copyPath = async () => { try { await navigator.clipboard.writeText(path); toast("Path copied"); } catch { toast("Could not copy", true); } };
  return (
    <div class="viewer">
      <Header title={name} sub={path} onBack={onClose}>
        {entry && !entry.untracked && !entry.conflict && <Button sm onClick={() => go([...base, "git"], { g: "changes", view: "diff", mode: entry.worktree !== "." ? "working" : "staged", path })}>Diff</Button>}
        {entry?.conflict && <Button sm danger onClick={() => go([...base, "git"], { g: "changes", view: "conflict", path })}>Resolve</Button>}
        <Button sm onClick={() => go([...base, "git"], { g: "history", path })}>History</Button>
        <IconButton icon="copy" label="Copy path" onClick={copyPath} />
      </Header>
      {isMd && text.data && !text.data.binary && (
        <div class="pad"><Segmented label="View as" value={showPreview ? "preview" : "source"} onChange={(v) => { setPreview(v === "preview"); if (line) selectLine(0); }} options={[["preview", "Preview"], ["source", "Source"]]} /></div>
      )}
      <div class="viewbody">
        {img && <ImageView devId={devId} wsId={wsId} path={path} />}
        {!img && text.error && <ErrorBox msg={text.error} />}
        {!img && text.loading && !text.data && <Spinner />}
        {!img && text.data && (text.data.binary
          ? <div class="pad"><Notice>Binary file ({fmtSize(text.data.size)}). There is no preview for this type.</Notice></div>
          : showPreview
            ? <div class="pad"><Markdown text={localizeLinks(localizeImages(text.data.content, dirOf(path) ?? ""), dirOf(path) ?? "")} img={(p, alt) => <WorkspaceImage devId={devId} wsId={wsId} path={p} alt={alt} />} fileHref={(p) => href([...base, "files"], { view: "file", path: p, dir: dirOf(p) })} />{text.data.truncated && <p class="faint small">The file is long; only the first part is shown.</p>}</div>
            : <CodeView file={text.data} line={line} onLine={selectLine} />)}
      </div>
    </div>
  );
}
