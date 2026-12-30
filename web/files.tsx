import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { fmtSize, rpc, toast, useLoad } from "./api.ts";
import { CodeView, type FileContent } from "./code.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { languageForFile } from "./lang.ts";
import { saveWorkspaceFile } from "./savefile.ts";
import { Menu } from "./menu.tsx";
import { useFlag } from "./prefs.ts";
import { type Route, go, href } from "./router.ts";
import { loadRawImage } from "./rawimage.ts";
import { TreeFileRow, TreeFolderRow } from "./tree.tsx";
import { Badge, Button, Card, Empty, ErrorBox, Field, FilePath, Header, IconButton, Notice, Segmented, Sheet, Spinner, type Tone } from "./ui.tsx";
import { type Entry, type Status, dirOf, isImage, letterOf } from "./wstypes.ts";
import { WorkspaceImage } from "./chat/image.tsx";
import { Markdown } from "./chat/Markdown.tsx";
import { localizeImages, localizeLinks } from "./chat/markdown.ts";

const LETTER: Record<string, [string, Tone]> = { M: ["M", "warn"], A: ["A", "ok"], D: ["D", "danger"], R: ["R", "accent"], C: ["C", "accent"], T: ["T", "warn"], U: ["!", "danger"], "?": ["?", "ok"] };
export function StatusBadge({ letter }: { letter: string }) {
  const [text, tone] = LETTER[letter] ?? [letter, "neutral" as Tone];
  return <Badge tone={tone} class="st">{text}</Badge>;
}

type TreeEntry = { name: string; type: "dir" | "file"; size: number };
type Tree = { path: string; entries: TreeEntry[]; total?: number };
type FsCaps = { write: boolean; policyWrite: boolean; readOnly: boolean; isGit: boolean };
type GrepHit = { path: string; line: number; col: number; len: number; text: string };
type GrepCursor = { path: string; line: number };
/** One page. `next` asks for the following one (absent on the last, and from a daemon that has no pages). */
type GrepRes = { hits: GrepHit[]; files: number; totalHits: number; truncated: boolean; next?: GrepCursor; searched?: number; of?: number };
type Found = { names: string[]; total?: number; next?: number; capped: boolean };
/** Results per page: a screenful or two. More are fetched as the list is scrolled. */
const PAGE = 100;

/** The end of a paged list: fetches the next page when it comes into view (`auto`), or when tapped. */
function MoreRow({ busy, auto, note, onMore }: { busy: boolean; auto: boolean; note?: string; onMore: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const act = useRef(onMore);
  act.current = onMore;
  useEffect(() => {
    if (busy || !auto || !ref.current) return;
    const o = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { o.disconnect(); act.current(); } }, { rootMargin: "200px" });
    o.observe(ref.current);
    return () => o.disconnect();
  }, [busy, auto]);
  return <div class="ide-more" ref={ref}>{busy ? <span class="faint xs">{note ?? "Loading more…"}</span> : <Button sm ghost onClick={onMore}>Load more</Button>}</div>;
}

// ---------------- persisted tabs & expanded folders ----------------
function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch { return fallback; }
}
function writeJson(key: string, val: unknown) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

type TabState = { tabs: string[]; preview: string | null };

function tabsKey(devId: string, wsId: string) { return `doroko:idetabs2:${devId}:${wsId}`; }

function readTabState(devId: string, wsId: string): TabState {
  const v = readJson<unknown>(tabsKey(devId, wsId), null);
  if (v && typeof v === "object" && Array.isArray((v as TabState).tabs)) {
    const tabs = (v as TabState).tabs.filter((x): x is string => typeof x === "string").slice(0, 24);
    const preview = typeof (v as TabState).preview === "string" && tabs.includes((v as TabState).preview!) ? (v as TabState).preview : null;
    return { tabs, preview };
  }
  return { tabs: [], preview: null };
}

function writeTabState(devId: string, wsId: string, next: TabState) {
  const clipped: TabState = {
    tabs: next.tabs.slice(-24),
    preview: next.preview && next.tabs.slice(-24).includes(next.preview) ? next.preview : null,
  };
  writeJson(tabsKey(devId, wsId), clipped);
  window.dispatchEvent(new CustomEvent("doroko:idetabs", { detail: { devId, wsId, state: clipped } }));
  return clipped;
}

function openIdeTab(devId: string, wsId: string, path: string, pin = false) {
  if (!path) return;
  const cur = readTabState(devId, wsId);
  if (cur.tabs.includes(path)) {
    if (pin && cur.preview === path) writeTabState(devId, wsId, { tabs: cur.tabs, preview: null });
    return;
  }
  if (!pin && cur.preview && cur.tabs.includes(cur.preview)) {
    const nextTabs = cur.tabs.map((p) => (p === cur.preview ? path : p));
    writeTabState(devId, wsId, { tabs: nextTabs, preview: path });
    return;
  }
  const nextTabs = [...cur.tabs, path].slice(-24);
  writeTabState(devId, wsId, { tabs: nextTabs, preview: pin ? cur.preview : path });
}

function pinIdeTab(devId: string, wsId: string, path: string) {
  if (!path) return;
  const cur = readTabState(devId, wsId);
  if (!cur.tabs.includes(path)) {
    writeTabState(devId, wsId, { tabs: [...cur.tabs, path], preview: cur.preview });
  } else if (cur.preview === path) {
    writeTabState(devId, wsId, { tabs: cur.tabs, preview: null });
  }
}

function useOpenTabs(devId: string, wsId: string) {
  const [state, setState] = useState<TabState>(() => readTabState(devId, wsId));
  useEffect(() => {
    setState(readTabState(devId, wsId));
    const onSync = (ev: Event) => {
      const d = (ev as CustomEvent).detail;
      if (d?.devId === devId && d?.wsId === wsId) setState(d.state);
    };
    window.addEventListener("doroko:idetabs", onSync);
    return () => window.removeEventListener("doroko:idetabs", onSync);
  }, [devId, wsId]);

  const closeTab = useCallback((path: string, current: string, onNavigate: (nextPath: string | null) => void) => {
    const cur = readTabState(devId, wsId);
    const idx = cur.tabs.indexOf(path);
    const nextTabs = cur.tabs.filter((p) => p !== path);
    const nextPreview = cur.preview === path ? null : cur.preview;
    writeTabState(devId, wsId, { tabs: nextTabs, preview: nextPreview });
    if (current === path) {
      const replacement = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null;
      onNavigate(replacement);
    }
  }, [devId, wsId]);

  const closeOthers = useCallback((keep: string) => {
    const cur = readTabState(devId, wsId);
    writeTabState(devId, wsId, { tabs: keep ? [keep] : [], preview: cur.preview === keep ? keep : null });
  }, [devId, wsId]);

  return {
    tabs: state.tabs,
    previewTab: state.preview,
    openTab: (p: string, pin = false) => openIdeTab(devId, wsId, p, pin),
    pinTab: (p: string) => pinIdeTab(devId, wsId, p),
    closeTab,
    closeOthers,
  };
}

export function fileIconName(name: string): IconName {
  if (isImage(name)) return "image";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "java", "php", "c", "cpp", "h", "hpp", "html", "css", "scss", "sql", "json", "yaml", "yml", "xml"].includes(ext)) return "code";
  return "file";
}

function useFsCaps(devId: string, wsId: string) {
  return useLoad<FsCaps>(() => rpc<FsCaps>(devId, "fs.caps", { ws: wsId }), [devId, wsId], 15_000);
}

export function ReadOnlySheet({ caps, capsError, onClose }: { caps?: { write: boolean; policyWrite: boolean; readOnly: boolean; isGit: boolean } | null; capsError?: string; onClose: () => void }) {
  const staleDaemon = !!capsError && /invalid request/i.test(capsError);
  const cmd = staleDaemon ? "doroko restart" : caps?.readOnly ? "doroko readonly off && doroko files write on" : "doroko files write on";
  const copy = async () => { try { await navigator.clipboard.writeText(cmd); toast("Command copied"); } catch { toast("Copy failed", true); } };
  return (
    <Sheet title={staleDaemon ? "Daemon update / restart required" : "Read-only workspace"} onClose={onClose}>
      <div class="stack">
        <p class="small">
          {staleDaemon
            ? "The connected device daemon is running an older build that does not yet expose file-write capabilities."
            : caps?.readOnly
              ? "This device is currently in Read-only mode, so the dashboard cannot edit, create, rename, or delete files."
              : "File editing from the Files IDE is off by default on this device."}
        </p>
        <p class="small faint">
          {staleDaemon
            ? "Restart or update the daemon on the device, then enable editing with `doroko files write on`:"
            : "Run this on the device to allow editing workspace files (effective immediately; secret files and paths outside the workspace stay protected):"}
        </p>
        <pre class="codeblock">{cmd}</pre>
        <Button primary block icon="copy" onClick={copy}>Copy CLI command</Button>
      </div>
    </Sheet>
  );
}

// ---------------- Shared Explorer + Global Grep Panel ----------------
export function FileExplorerPanel({
  devId, wsId, base, route, status, initialMode, onSelectFile,
}: {
  devId: string; wsId: string; base: string[]; route: Route; status: Status | null; initialMode?: "explorer" | "search"; onSelectFile?: () => void;
}) {
  const urlDir = route.q.get("dir") ?? "";
  const activePath = route.q.get("path") ?? "";
  const [mode, setMode] = useState<"explorer" | "search">(() => initialMode ?? (route.q.get("fmode") === "search" ? "search" : "explorer"));
  const grepInputRef = useRef<HTMLInputElement>(null);
  const caps = useFsCaps(devId, wsId);
  const writable = !!caps.data?.write;
  const [roInfo, setRoInfo] = useState(false);

  // ---- Tree state ----
  const expKey = `doroko:exp:${devId}:${wsId}`;
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const arr = readJson<unknown>(expKey, []);
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
  });
  const [trees, setTrees] = useState<Record<string, Tree>>({});
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(new Set());
  const [treeError, setTreeError] = useState("");
  const [filterQ, setFilterQ] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [foundBusy, setFoundBusy] = useState(false);
  const [foundStuck, setFoundStuck] = useState(false);
  const findRun = useRef(0); // the newest search; answers to an older one are dropped

  // ---- Create / Rename sheets ----
  const [createKind, setCreateKind] = useState<"file" | "dir" | null>(null);
  const [createPath, setCreatePath] = useState("");
  const [renameFrom, setRenameFrom] = useState<string | null>(null);
  const [renameTo, setRenameTo] = useState("");
  const [crudBusy, setCrudBusy] = useState(false);

  // ---- Global Grep state ----
  const [grepQ, setGrepQ] = useState("");
  const [grepCase, setGrepCase] = useState(false);
  const [grepWord, setGrepWord] = useState(false);
  const [grepRegex, setGrepRegex] = useState(false);
  const [grepInclude, setGrepInclude] = useState("");
  const [grepRes, setGrepRes] = useState<GrepRes | null>(null);
  const [grepErr, setGrepErr] = useState("");
  const [grepNote, setGrepNote] = useState("");
  const [grepBusy, setGrepBusy] = useState(false);
  const grepRun = useRef(0);
  useEffect(() => () => { grepRun.current++; findRun.current++; }, []);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(new Set());
  const [showReplace, setShowReplace] = useState(false);
  const [replaceText, setReplaceText] = useState("");
  const [replacing, setReplacing] = useState(false);

  const loadDir = useCallback(async (dirPath: string) => {
    setLoadingDirs((s) => new Set(s).add(dirPath));
    try {
      const r = await rpc<Tree>(devId, "fs.tree", { ws: wsId, path: dirPath });
      setTrees((t) => ({ ...t, [dirPath]: r }));
      if (dirPath === "") setTreeError("");
    } catch (e) {
      if (dirPath === "") setTreeError((e as Error).message);
      else toast((e as Error).message, true);
    } finally {
      setLoadingDirs((s) => { const n = new Set(s); n.delete(dirPath); return n; });
    }
  }, [devId, wsId]);

  const refreshTree = useCallback(() => {
    void loadDir("");
    expanded.forEach((d) => { void loadDir(d); });
  }, [loadDir, expanded]);

  // Initial root load + expanded folders
  useEffect(() => {
    setTrees({});
    void loadDir("");
    expanded.forEach((d) => { if (d) void loadDir(d); });
  }, [devId, wsId]);

  // Auto-expand ancestors of urlDir or activePath
  useEffect(() => {
    const target = activePath ? dirOf(activePath) ?? "" : urlDir;
    if (!target) return;
    const parts = target.split("/").filter(Boolean);
    const toOpen: string[] = [];
    for (let i = 0; i < parts.length; i++) toOpen.push(parts.slice(0, i + 1).join("/"));
    setExpanded((cur) => {
      let changed = false;
      const n = new Set(cur);
      for (const d of toOpen) {
        if (!n.has(d)) { n.add(d); changed = true; void loadDir(d); }
        else if (!trees[d]) { void loadDir(d); }
      }
      if (changed) writeJson(expKey, [...n].slice(0, 60));
      return changed ? n : cur;
    });
  }, [urlDir, activePath]);

  // Reload on live filesystem change events
  useEffect(() => {
    const onMsg = (ev: Event) => {
      const e = (ev as CustomEvent).detail;
      if (e?.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "fs") refreshTree();
    };
    window.addEventListener("doroko:live", onMsg);
    return () => window.removeEventListener("doroko:live", onMsg);
  }, [devId, wsId, refreshTree]);

  // Keyboard shortcut Ctrl/Cmd+Shift+F -> jump to Search/Grep and focus input
  const focusGrep = useCallback(() => {
    setMode("search");
    requestAnimationFrame(() => {
      grepInputRef.current?.focus();
      grepInputRef.current?.select();
    });
  }, []);

  useEffect(() => {
    if (initialMode === "search") focusGrep();
  }, [initialMode, focusGrep]);

  useEffect(() => {
    const onSearchEv = () => focusGrep();
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        focusGrep();
      }
    };
    window.addEventListener("doroko:files-search", onSearchEv);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("doroko:files-search", onSearchEv);
      document.removeEventListener("keydown", onKey);
    };
  }, [focusGrep]);

  // Filename filter (Explorer)
  useEffect(() => {
    findRun.current++;
    setFoundBusy(false); setFoundStuck(false);
    if (!filterQ.trim()) { setFound(null); return; }
    const t = setTimeout(() => void findPage(null), 220);
    return () => clearTimeout(t);
  }, [filterQ, devId, wsId]);
  const findPage = async (before: Found | null) => {
    const run = findRun.current;
    setFoundBusy(true); setFoundStuck(false);
    try {
      const r = await rpc<{ results: string[]; capped?: boolean; total?: number; next?: number }>(devId, "fs.find", { ws: wsId, q: filterQ.trim(), limit: PAGE, ...(before?.next ? { offset: before.next } : {}) });
      if (run !== findRun.current) return;
      setFound({ names: before ? [...new Set([...before.names, ...r.results])] : r.results, total: r.total, next: r.next, capped: !!r.capped });
    } catch (e) {
      if (run === findRun.current) { setFoundStuck(true); toast((e as Error).message, true); }
    } finally { if (run === findRun.current) setFoundBusy(false); }
  };

  // Global grep across workspace (with automatic git.grep fallback if daemon is older)
  const grepParams = (term: string) => ({
    ws: wsId, q: term,
    ...(grepCase ? { caseSensitive: true } : {}),
    ...(grepWord ? { wholeWord: true } : {}),
    ...(grepRegex ? { regex: true } : {}),
    ...(grepInclude.trim() ? { include: grepInclude.trim() } : {}),
  });
  /** Fetch until a page is full or all is searched. The device answers after a moment even without hits, so this shows progress and can be dropped. */
  const fillPage = async (term: string, before: GrepRes | null, run: number) => {
    let acc = before, got = 0;
    do {
      const r = await rpc<GrepRes>(devId, "fs.grep", { ...grepParams(term), limit: PAGE - got, ...(acc?.next ? { after: acc.next } : {}) });
      if (run !== grepRun.current) return;
      const hits: GrepHit[] = acc ? [...acc.hits, ...r.hits] : r.hits;
      acc = { ...r, hits, files: new Set(hits.map((h) => h.path)).size, totalHits: hits.length };
      got += r.hits.length;
      setGrepRes(acc);
    } while (acc.next && got < PAGE);
  };
  const moreGrep = async () => {
    if (!grepRes?.next || grepBusy || replacing) return;
    const run = grepRun.current;
    setGrepBusy(true); setGrepErr("");
    try { await fillPage(grepQ.trim(), grepRes, run); }
    catch (e) { if (run === grepRun.current) setGrepErr((e as Error).message); }
    finally { if (run === grepRun.current) setGrepBusy(false); }
  };

  const runGrep = useCallback(async (qStr: string) => {
    const term = qStr.trim(), run = ++grepRun.current;
    if (!term) {
      setGrepBusy(false); setGrepRes(null); setGrepErr(""); setGrepNote(""); return; }
    setGrepBusy(true); setGrepErr(""); setGrepNote("");
    try {
      setCollapsedFiles(new Set());
      await fillPage(term, null, run);
    } catch (e) {
      if (run !== grepRun.current) return;
      const msg = (e as Error).message;
      if (/invalid request/i.test(msg)) {
        if (term.length < 2) {
          setGrepRes(null);
          setGrepErr("");
          setGrepNote("Type at least 2 characters (restart the daemon/server to enable single-char, regex, and filter search).");
        } else {
          try {
            const g = await rpc<{ hits: { path: string; line: number; text: string }[]; truncated: boolean }>(devId, "git.grep", { ws: wsId, q: term });
            if (run !== grepRun.current) return;
            const lower = term.toLowerCase();
            const files = new Set<string>();
            const hits: GrepHit[] = g.hits.map((h) => {
              files.add(h.path);
              const idx = h.text.toLowerCase().indexOf(lower);
              return { path: h.path, line: h.line, col: idx >= 0 ? idx : 0, len: idx >= 0 ? term.length : 0, text: h.text };
            });
            setGrepRes({ hits, files: files.size, totalHits: hits.length, truncated: g.truncated });
            setCollapsedFiles(new Set());
            setGrepNote((grepCase || grepWord || grepRegex || grepInclude.trim())
              ? "Using basic Git grep (restart the server/daemon to enable Aa, W, .*, and file filter)."
              : "");
          } catch (e2) {
            setGrepErr((e2 as Error).message);
          }
        }
      } else {
        setGrepErr(msg);
      }
    } finally {
      if (run === grepRun.current) setGrepBusy(false);
    }
  }, [devId, wsId, grepCase, grepWord, grepRegex, grepInclude]);

  useEffect(() => {
    grepRun.current++; // what is still running is for other words or options
    setGrepBusy(false);
    if (mode !== "search") return;
    if (!grepQ.trim()) { setGrepRes(null); setGrepErr(""); setGrepNote(""); return; }
    const t = setTimeout(() => { void runGrep(grepQ); }, 280);
    return () => clearTimeout(t);
  }, [mode, grepQ, grepCase, grepWord, grepRegex, grepInclude, runGrep]);

  const toggleDir = (dirPath: string) => {
    setExpanded((cur) => {
      const n = new Set(cur);
      if (n.has(dirPath)) n.delete(dirPath);
      else { n.add(dirPath); if (!trees[dirPath]) void loadDir(dirPath); }
      writeJson(expKey, [...n].slice(0, 60));
      return n;
    });
  };

  const collapseAll = () => {
    setExpanded(new Set());
    writeJson(expKey, []);
  };

  const revealActive = () => {
    if (!activePath) return;
    const d = dirOf(activePath);
    if (!d) return;
    const parts = d.split("/");
    const next = new Set(expanded);
    for (let i = 0; i < parts.length; i++) {
      const p = parts.slice(0, i + 1).join("/");
      next.add(p);
      if (!trees[p]) void loadDir(p);
    }
    setExpanded(next);
    writeJson(expKey, [...next].slice(0, 60));
  };

  const openFile = (p: string, line?: number, pin = false) => {
    openIdeTab(devId, wsId, p, pin);
    go([...base, "files"], { view: "file", path: p, dir: dirOf(p), line: line ? String(line) : undefined });
    onSelectFile?.();
  };

  const changed = useMemo(() => new Map((status?.entries ?? []).map((e: Entry) => [e.path, letterOf(e)])), [status]);
  const dirtyDir = useCallback((dirPath: string) => (status?.entries ?? []).some((e) => e.path.startsWith(dirPath + "/")), [status]);

  // CRUD handlers
  const openNew = (kind: "file" | "dir", inDir = "") => {
    if (!writable) { setRoInfo(true); return; }
    setCreateKind(kind);
    setCreatePath(inDir ? inDir + "/" : urlDir ? urlDir + "/" : "");
  };
  const submitCreate = async (e: Event) => {
    e.preventDefault();
    const clean = createPath.trim().replace(/^\/+|\/+$/g, "");
    if (!clean || !createKind || crudBusy) return;
    setCrudBusy(true);
    try {
      if (createKind === "dir") {
        await rpc(devId, "fs.mkdir", { ws: wsId, path: clean });
        toast(`Created folder ${clean}`);
        setCreateKind(null);
        refreshTree();
      } else {
        await saveWorkspaceFile(devId, wsId, clean, "");
        toast(`Created ${clean}`);
        setCreateKind(null);
        refreshTree();
        openFile(clean, undefined, true);
      }
    } catch (err) { toast((err as Error).message, true); }
    finally { setCrudBusy(false); }
  };

  const submitRename = async (e: Event) => {
    e.preventDefault();
    const to = renameTo.trim().replace(/^\/+|\/+$/g, "");
    if (!renameFrom || !to || to === renameFrom || crudBusy) return;
    setCrudBusy(true);
    try {
      await rpc(devId, "fs.rename", { ws: wsId, from: renameFrom, to });
      toast(`Renamed to ${to}`);
      const wasActive = activePath === renameFrom;
      setRenameFrom(null);
      refreshTree();
      if (wasActive) openFile(to);
    } catch (err) { toast((err as Error).message, true); }
    finally { setCrudBusy(false); }
  };

  const deleteItem = async (path: string, isDir: boolean) => {
    if (!writable) { setRoInfo(true); return; }
    if (!confirm(`Delete ${isDir ? "folder" : "file"} "${path}"?${isDir ? " Everything inside it will be removed from disk." : " This cannot be undone."}`)) return;
    try {
      await rpc(devId, "fs.delete", { ws: wsId, path });
      toast(`Deleted ${path}`);
      refreshTree();
      if (activePath === path || activePath.startsWith(path + "/")) {
        go([...base, "files"], urlDir ? { dir: urlDir } : {});
      }
    } catch (err) { toast((err as Error).message, true); }
  };

  // Replace across all matched files
  const replaceAll = async () => {
    if (!writable || !grepRes || !grepRes.hits.length || replacing) return;
    const all = new Set(grepRes.hits.map((h) => h.path)), run = grepRun.current;
    setReplacing(true);
    try { // every matching file, not only those of the pages shown so far
      for (let after = grepRes.next; after;) {
        const r: GrepRes = await rpc<GrepRes>(devId, "fs.grep", { ...grepParams(grepQ.trim()), limit: 200, after });
        if (run !== grepRun.current) { setReplacing(false); return; }
        for (const h of r.hits) all.add(h.path);
        after = r.next;
      }
    } catch (err) { setReplacing(false); toast((err as Error).message, true); return; }
    const files = [...all];
    setReplacing(false);
    if (!confirm(`Replace matches of "${grepQ.trim()}" with "${replaceText}" across ${files.length} file${files.length === 1 ? "" : "s"}?`)) return;
    setReplacing(true);
    let updated = 0;
    try {
      const src = grepRegex ? grepQ.trim() : grepQ.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pat = grepWord ? `(?<![A-Za-z0-9_])(?:${src})(?![A-Za-z0-9_])` : src;
      const re = new RegExp(pat, grepCase ? "g" : "gi");
      for (const p of files) {
        const cur = await rpc<FileContent>(devId, "fs.read", { ws: wsId, path: p });
        if (cur.binary || cur.truncated) continue;
        const next = cur.content.replace(re, replaceText);
        if (next !== cur.content) {
          await saveWorkspaceFile(devId, wsId, p, next, { expectedMtime: cur.mtimeMs });
          updated++;
        }
      }
      toast(`Updated ${updated} file${updated === 1 ? "" : "s"}`);
      void runGrep(grepQ);
    } catch (err) { toast((err as Error).message, true); }
    finally { setReplacing(false); }
  };

  // Group grep hits by file
  const grepGroups = useMemo(() => {
    if (!grepRes) return [];
    const map = new Map<string, GrepHit[]>();
    for (const h of grepRes.hits) {
      let arr = map.get(h.path);
      if (!arr) { arr = []; map.set(h.path, arr); }
      arr.push(h);
    }
    return [...map.entries()];
  }, [grepRes]);

  const nChanged = status?.entries.length ?? 0;
  const rootTree = trees[""];
  const parts = urlDir ? urlDir.split("/") : [];

  const renderTree = (dirPath: string, depth: number): preact.ComponentChildren => {
    const t = trees[dirPath];
    if (!t) return loadingDirs.has(dirPath) ? <div class="ide-tree-note faint xs" style={{ paddingLeft: 16 + depth * 14 }}>Loading…</div> : null;
    if (t.entries.length === 0) return <div class="ide-tree-note faint xs" style={{ paddingLeft: 16 + depth * 14 }}>Empty folder</div>;
    return (
      <>
        {t.entries.map((e) => {
          const path = dirPath ? `${dirPath}/${e.name}` : e.name;
          if (e.type === "dir") {
            const isOpen = expanded.has(path);
            return (
              <div key={"d:" + path}>
                <TreeFolderRow
                  depth={depth}
                  open={isOpen}
                  active={urlDir === path}
                  onToggle={() => toggleDir(path)}
                  label={<span class="truncate">{e.name}</span>}
                  end={dirtyDir(path) ? <span class="dirty-dot" title="Contains changes" /> : undefined}
                  trailing={
                    <Menu label={`Folder actions for ${path}`} title={e.name} class="ide-tmenu" items={[
                      writable && { icon: "file-plus", label: "New file inside", onClick: () => openNew("file", path) },
                      writable && { icon: "folder-plus", label: "New folder inside", onClick: () => openNew("dir", path) },
                      writable && { icon: "pencil", label: "Rename", onClick: () => { setRenameFrom(path); setRenameTo(path); } },
                      { icon: "copy", label: "Copy path", onClick: async () => { try { await navigator.clipboard.writeText(path); toast("Path copied"); } catch {} } },
                      writable && { icon: "trash", label: "Delete folder", danger: true, onClick: () => void deleteItem(path, true) },
                    ]} />
                  }
                />
                {isOpen && renderTree(path, depth + 1)}
              </div>
            );
          }
          const letter = changed.get(path);
          const sel = activePath === path;
          return (
            <TreeFileRow
              key={"f:" + path}
              depth={depth}
              icon={fileIconName(e.name)}
              selected={sel}
              href={href([...base, "files"], { dir: dirOf(path), view: "file", path })}
              onClick={(ev) => { ev.preventDefault(); openFile(path, undefined, ev.detail >= 2); }}
              label={<span class="truncate">{e.name}</span>}
              end={letter ? <StatusBadge letter={letter} /> : undefined}
              trailing={
                <Menu label={`File actions for ${path}`} title={e.name} class="ide-tmenu" items={[
                  { icon: "code", label: "Open file", onClick: () => openFile(path) },
                  !!letter && letter !== "?" && { icon: "changes", label: "Git diff", onClick: () => go([...base, "git"], { g: "changes", view: "diff", mode: "working", path }) },
                  caps.data?.isGit && { icon: "history", label: "Git history", onClick: () => go([...base, "git"], { g: "history", path }) },
                  { icon: "copy", label: "Copy path", onClick: async () => { try { await navigator.clipboard.writeText(path); toast("Path copied"); } catch {} } },
                  writable && { icon: "pencil", label: "Rename", onClick: () => { setRenameFrom(path); setRenameTo(path); } },
                  writable && { icon: "trash", label: "Delete file", danger: true, onClick: () => void deleteItem(path, false) },
                ]} />
              }
            />
          );
        })}
        {t.total !== undefined && t.total > t.entries.length && (
          <div class="ide-tree-note faint xs" style={{ paddingLeft: 16 + depth * 14 }}>
            Showing {t.entries.length.toLocaleString()} of {t.total.toLocaleString()} entries. Use search for the rest.
          </div>
        )}
      </>
    );
  };

  return (
    <div class="ide-explorer">
      <div class="ide-exp-top">
        <Segmented label="Sidebar view" value={mode} onChange={setMode} options={[["explorer", "Explorer"], ["search", "Search"]]} />
        <button type="button" class="ide-perm-pill" onClick={() => setRoInfo(true)} title={writable ? "File editing enabled" : "Read-only mode (tap to see how to enable editing)"}>
          <Badge tone={writable ? "ok" : "neutral"}>{writable ? "Editable" : "Read-only"}</Badge>
        </button>
      </div>

      {mode === "explorer" && (
        <>
          <div class="ide-exp-bar">
            <div class="ide-searchbox">
              <Icon name="search" size={15} />
              <input type="search" aria-label="Filter files by name" placeholder="Filter files by name…" value={filterQ}
                autocapitalize="none" autocorrect="off" spellcheck={false}
                onInput={(e) => setFilterQ((e.currentTarget as HTMLInputElement).value)}
                onKeyDown={(e) => { if (e.key === "Escape" && filterQ) { e.preventDefault(); setFilterQ(""); } }} />
            </div>
            <div class="ide-exp-tools">
              <IconButton icon="file-plus" label="New file" onClick={() => openNew("file")} />
              <IconButton icon="folder-plus" label="New folder" onClick={() => openNew("dir")} />
              {activePath && <IconButton icon="crosshair" label="Reveal active file" onClick={revealActive} />}
              <IconButton icon="fold-all" label="Collapse all folders" onClick={collapseAll} />
              <IconButton icon="refresh" label="Refresh tree" onClick={refreshTree} />
            </div>
          </div>

          <nav class="crumbs small faint" aria-label="Breadcrumb">
            <a class="btn-link" href={href([...base, "files"])}>root</a>
            {parts.map((p, i) => (
              <span key={i} class="crumb">/ <a class="btn-link" href={href([...base, "files"], { dir: parts.slice(0, i + 1).join("/") })}>{p}</a></span>
            ))}
            {nChanged > 0 && (
              <a class="btn-link" href={href([...base, "git"], { g: "changes" })}>{nChanged} changed</a>
            )}
          </nav>

          {found ? (
            <div class="ide-tree-card">
              <div class="list">
                {found.names.map((p) => (
                  <a class={"ide-find-row" + (activePath === p ? " sel" : "")} key={p}
                    href={href([...base, "files"], { view: "file", path: p, dir: dirOf(p) })}
                    onClick={(ev) => { ev.preventDefault(); openFile(p); }}>
                    <Icon name={fileIconName(p)} size={15} class="faint shrink-0" />
                    <FilePath path={p} />
                    {changed.get(p) && <StatusBadge letter={changed.get(p)!} />}
                  </a>
                ))}
                {found.names.length === 0 && <p class="faint small pad">No matching files.</p>}
                {found.next !== undefined && <MoreRow busy={foundBusy} auto={!foundStuck} onMore={() => void findPage(found)} />}
                {found.next !== undefined && found.total !== undefined && <p class="faint xs pad">{found.names.length.toLocaleString()} of {found.total.toLocaleString()} matches</p>}
                {found.next === undefined && found.capped && found.names.length > 0 && <p class="faint xs pad">Showing first {found.names.length} matches. Type more to narrow.</p>}
              </div>
            </div>
          ) : (
            <div class="ide-tree-card">
              {treeError && <ErrorBox msg={treeError} retry={refreshTree} />}
              {!rootTree && loadingDirs.has("") && <Spinner />}
              {rootTree && <div class="ide-tree" role="tree" aria-label="Workspace files">{renderTree("", 0)}</div>}
            </div>
          )}
        </>
      )}

      {mode === "search" && (
        <div class="ide-grep-panel">
          <div class="ide-searchbox">
            <Icon name="search" size={15} />
            <input ref={grepInputRef} type="search" aria-label="Search across files" placeholder="Grep across all files…" value={grepQ}
              autocapitalize="none" autocorrect="off" spellcheck={false}
              onInput={(e) => setGrepQ((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => { if (e.key === "Enter") void runGrep(grepQ); else if (e.key === "Escape" && grepQ) { e.preventDefault(); setGrepQ(""); } }} />
          </div>

          <div class="ide-grep-opts">
            <div class="cluster">
              <button type="button" class={"ide-opt-btn" + (grepCase ? " on" : "")} aria-pressed={grepCase} title="Match Case" onClick={() => setGrepCase(!grepCase)}>Aa</button>
              <button type="button" class={"ide-opt-btn" + (grepWord ? " on" : "")} aria-pressed={grepWord} title="Match Whole Word" onClick={() => setGrepWord(!grepWord)}>W</button>
              <button type="button" class={"ide-opt-btn" + (grepRegex ? " on" : "")} aria-pressed={grepRegex} title="Use Regular Expression" onClick={() => setGrepRegex(!grepRegex)}>.*</button>
            </div>
            {writable && (
              <Button sm ghost icon="replace" class={showReplace ? "btn-on" : ""} onClick={() => setShowReplace(!showReplace)}>Replace</Button>
            )}
          </div>

          <input type="text" class="ide-grep-include" aria-label="Files to include or exclude" placeholder="Files filter (e.g. web/*.tsx, !*.test.ts)"
            value={grepInclude} autocapitalize="none" autocorrect="off" spellcheck={false}
            onInput={(e) => setGrepInclude((e.currentTarget as HTMLInputElement).value)} />

          {showReplace && writable && (
            <div class="input-row">
              <input aria-label="Replace with" placeholder="Replace with…" value={replaceText}
                autocapitalize="none" autocorrect="off" spellcheck={false}
                onInput={(e) => setReplaceText((e.currentTarget as HTMLInputElement).value)} />
              <Button sm primary disabled={replacing || grepBusy || !grepRes?.hits.length} onClick={() => void replaceAll()}>
                {replacing ? "Replacing…" : "Replace all"}
              </Button>
            </div>
          )}

          {grepNote && <Notice tone="warn">{grepNote}</Notice>}
          {grepErr && <ErrorBox msg={grepErr} />}
          {grepBusy && !grepRes && <Spinner />}
          {grepRes && (
            <div class="ide-grep-summary small faint">
              <span>{grepRes.totalHits.toLocaleString()}{grepRes.next ? "+" : ""} result{grepRes.totalHits === 1 && !grepRes.next ? "" : "s"} in {grepRes.files.toLocaleString()} file{grepRes.files === 1 ? "" : "s"}{grepRes.truncated && !grepRes.next ? " (capped)" : ""}{grepBusy && grepRes.next && grepRes.of ? ` · searching, ${Math.floor((100 * (grepRes.searched ?? 0)) / grepRes.of)}%` : ""}</span>
            </div>
          )}
          {grepRes && !grepRes.next && grepGroups.length === 0 && (
            <Card><Empty icon="search" title="No matches found">Try adjusting case, whole word, or file filter.</Empty></Card>
          )}
          {grepGroups.length > 0 && (
            <div class="ide-grep-results">
              {grepGroups.map(([filePath, hits]) => {
                const folded = collapsedFiles.has(filePath);
                const letter = changed.get(filePath);
                return (
                  <div class="ide-grep-file" key={filePath}>
                    <button type="button" class="ide-grep-fhead" aria-expanded={!folded}
                      onClick={() => setCollapsedFiles((s) => { const n = new Set(s); if (n.has(filePath)) n.delete(filePath); else n.add(filePath); return n; })}>
                      <Icon name={folded ? "chevron-right" : "chevron-down"} size={14} class="faint shrink-0" />
                      <Icon name={fileIconName(filePath)} size={14} class="faint shrink-0" />
                      <FilePath path={filePath} />
                      {letter && <StatusBadge letter={letter} />}
                      <span class="ide-grep-count">{hits.length}</span>
                    </button>
                    {!folded && (
                      <div class="ide-grep-hits">
                        {hits.map((h, idx) => {
                          const pre = h.text.slice(0, h.col);
                          const mid = h.text.slice(h.col, h.col + h.len);
                          const post = h.text.slice(h.col + h.len);
                          return (
                            <a class="ide-grep-hit" key={`${h.line}:${h.col}:${idx}`}
                              href={href([...base, "files"], { view: "file", path: h.path, dir: dirOf(h.path), line: String(h.line) })}
                              onClick={(ev) => { ev.preventDefault(); openFile(h.path, h.line); }}>
                              <span class="ide-grep-ln">{h.line}</span>
                              <span class="ide-grep-line">
                                {pre}<mark class="ide-grep-hl">{mid}</mark>{post}
                              </span>
                            </a>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {grepRes?.next && <MoreRow busy={grepBusy} auto={!grepErr && !replacing} note="Searching…" onMore={() => void moreGrep()} />}
        </div>
      )}

      {createKind && (
        <Sheet title={createKind === "file" ? "New file" : "New folder"} onClose={() => setCreateKind(null)}>
          <form class="stack" onSubmit={submitCreate}>
            <Field label={createKind === "file" ? "File path" : "Folder path"} id="ide-new-path" hint="Relative to workspace root (e.g. src/utils/helper.ts)">
              <input id="ide-new-path" value={createPath} autocapitalize="none" autocorrect="off" spellcheck={false}
                placeholder={createKind === "file" ? "src/index.ts" : "src/components"}
                onInput={(e) => setCreatePath((e.currentTarget as HTMLInputElement).value)} autoFocus />
            </Field>
            <Button type="submit" primary block disabled={crudBusy || !createPath.trim()}>
              {crudBusy ? "Creating…" : createKind === "file" ? "Create & open" : "Create folder"}
            </Button>
          </form>
        </Sheet>
      )}

      {renameFrom && (
        <Sheet title="Rename / Move" onClose={() => setRenameFrom(null)}>
          <form class="stack" onSubmit={submitRename}>
            <Field label="New path" id="ide-rename-path" hint={`Moving from ${renameFrom}`}>
              <input id="ide-rename-path" value={renameTo} autocapitalize="none" autocorrect="off" spellcheck={false}
                onInput={(e) => setRenameTo((e.currentTarget as HTMLInputElement).value)} autoFocus />
            </Field>
            <Button type="submit" primary block disabled={crudBusy || !renameTo.trim() || renameTo.trim() === renameFrom}>
              {crudBusy ? "Moving…" : "Rename"}
            </Button>
          </form>
        </Sheet>
      )}

      {roInfo && <ReadOnlySheet caps={caps.data} capsError={caps.error} onClose={() => setRoInfo(false)} />}
    </div>
  );
}

/**
 * The primary workspace view: IDE Explorer + Global Grep across files.
 */
export function FilesTab({ devId, wsId, base, route, status }: { devId: string; wsId: string; base: string[]; route: Route; status: Status | null }) {
  return <FileExplorerPanel devId={devId} wsId={wsId} base={base} route={route} status={status} />;
}

// ---------------- Image Viewer ----------------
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

// ---------------- IDE File Viewer & Editor ----------------
export function FileViewer({
  devId, wsId, base, path, status, line, route, onClose,
}: {
  devId: string; wsId: string; base: string[]; path: string; status: Status | null; line?: number; route?: Route; onClose: () => void;
}) {
  const img = isImage(path);
  const text = useLoad(
    async () => (img ? null : rpc<FileContent>(devId, "fs.read", { ws: wsId, path })),
    [devId, wsId, path], 0,
    (e) => e.t === "changed" && e.dev === devId && e.ws === wsId && e.ev === "fs",
  );
  const caps = useFsCaps(devId, wsId);
  const { tabs, previewTab, openTab, pinTab, closeTab, closeOthers } = useOpenTabs(devId, wsId);
  const [dirtyMap, setDirtyMap] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [drawerMode, setDrawerMode] = useState<"explorer" | "search" | null>(null);
  const [crumbDir, setCrumbDir] = useState<string | null>(null);
  const [crumbEntries, setCrumbEntries] = useState<TreeEntry[] | null>(null);
  const [roInfo, setRoInfo] = useState(false);

  const entry = status?.entries.find((e) => e.path === path);
  const name = path.split("/").pop() ?? path;
  const isMd = /\.(md|markdown)$/i.test(path);
  const [preview, setPreview] = useFlag("mdPreview", true);
  const showPreview = isMd && preview && !line;
  const writable = !!caps.data?.write;
  const lang = useMemo(() => languageForFile(path), [path]);

  useEffect(() => { openTab(path, false); }, [path]);
  useEffect(() => {
    const onSearchEv = () => {
      if (matchMedia("(max-width: 1099px)").matches) setDrawerMode("search");
    };
    window.addEventListener("doroko:files-search", onSearchEv);
    return () => window.removeEventListener("doroko:files-search", onSearchEv);
  }, []);

  // Load sibling entries when tapping a breadcrumb segment
  useEffect(() => {
    if (crumbDir === null) { setCrumbEntries(null); return; }
    let dead = false;
    rpc<Tree>(devId, "fs.tree", { ws: wsId, path: crumbDir })
      .then((r) => { if (!dead) setCrumbEntries(r.entries); })
      .catch((e) => { if (!dead) { toast((e as Error).message, true); setCrumbDir(null); } });
    return () => { dead = true; };
  }, [crumbDir, devId, wsId]);

  const selectLine = (n: number) => {
    const [pathPart, query = ""] = location.hash.split("?");
    const q = new URLSearchParams(query);
    if (n) q.set("line", String(n)); else q.delete("line");
    history.replaceState(null, "", location.pathname + location.search + pathPart + (q.toString() ? "?" + q.toString() : ""));
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  };

  const copyPath = async () => { try { await navigator.clipboard.writeText(path); toast("Path copied"); } catch { toast("Could not copy", true); } };

  const switchTo = (nextPath: string) => {
    if (nextPath === path) return;
    if (dirtyMap[path] && !confirm(`You have unsaved changes in ${name}. Switch files anyway?`)) return;
    go([...base, "files"], { view: "file", path: nextPath, dir: dirOf(nextPath) });
  };

  const handleCloseTab = (target: string) => {
    if (dirtyMap[target] && !confirm(`Discard unsaved changes in ${target.split("/").pop()}?`)) return;
    closeTab(target, path, (next) => {
      if (next) go([...base, "files"], { view: "file", path: next, dir: dirOf(next) });
      else onClose();
    });
  };

  const handleSave = async (content: string) => {
    setSaving(true);
    try {
      await saveWorkspaceFile(devId, wsId, path, content, { expectedMtime: text.data?.mtimeMs });
      toast(`Saved ${name}`);
      await text.reload();
    } catch (e) {
      const msg = (e as Error).message;
      if (/changed on disk/i.test(msg) && confirm("This file was modified on disk since you opened it. Overwrite it with your changes?")) {
        try {
          await saveWorkspaceFile(devId, wsId, path, content, { force: true });
          toast(`Saved ${name}`);
          await text.reload();
          return;
        } catch (e2) { toast((e2 as Error).message, true); }
      } else {
        toast(msg, true);
      }
    } finally {
      setSaving(false);
    }
  };

  const pathParts = path.split("/");
  const fallbackRoute: Route = route ?? { parts: [], q: new URLSearchParams({ view: "file", path, ...(dirOf(path) ? { dir: dirOf(path)! } : {}) }) };
  const fileData = text.data?.path === path ? text.data : null;

  return (
    <div class="viewer ide-viewer">
      <Header title={name} sub={path} onBack={onClose}>
        <Button sm ghost icon="folder" class="m-only-btn" onClick={() => setDrawerMode("explorer")}>Files</Button>
        {entry && !entry.untracked && !entry.conflict && (
          <Button sm onClick={() => go([...base, "git"], { g: "changes", view: "diff", mode: entry.worktree !== "." ? "working" : "staged", path })}>Diff</Button>
        )}
        {entry?.conflict && (
          <Button sm danger onClick={() => go([...base, "git"], { g: "changes", view: "conflict", path })}>Resolve</Button>
        )}
        <Menu label="File options" title={name} items={[
          { icon: "copy", label: "Copy relative path", onClick: () => void copyPath() },
          caps.data?.isGit && { icon: "history", label: "File git history", onClick: () => go([...base, "git"], { g: "history", path }) },
          { icon: "folder", label: "Open Explorer / Search", onClick: () => setDrawerMode("explorer") },
          { icon: "search", label: "Search across files", onClick: () => setDrawerMode("search") },
          previewTab === path && { icon: "check", label: "Keep tab open", onClick: () => pinTab(path) },
          tabs.length > 1 && { icon: "x", label: "Close other tabs", onClick: () => closeOthers(path) },
          { icon: "info", label: writable ? "Editing enabled" : "Read-only info", onClick: () => setRoInfo(true) },
        ]} />
      </Header>

      {tabs.length > 0 && (
        <div class="ide-tabs" role="tablist" aria-label="Open files">
          {tabs.map((t) => {
            const active = t === path;
            const isPreview = t === previewTab;
            const tName = t.split("/").pop() ?? t;
            const tDirty = !!dirtyMap[t];
            const tEntry = status?.entries.find((e) => e.path === t);
            return (
              <div class={"ide-tab" + (active ? " active" : "") + (isPreview ? " preview" : "")} key={t} role="tab" aria-selected={active}>
                <button type="button" class="ide-tab-btn" onClick={() => switchTo(t)} onDblClick={() => pinTab(t)} title={isPreview ? `${t} (preview — double-click to keep open)` : t}>
                  <Icon name={fileIconName(tName)} size={13} class="faint shrink-0" />
                  <span class="truncate">{tName}</span>
                  {tDirty && <span class="ide-tab-dirty" title="Unsaved changes" />}
                  {!tDirty && tEntry && <span class="dirty-dot" title="Modified in Git" />}
                </button>
                <button type="button" class="ide-tab-x" aria-label={`Close ${tName}`} onClick={() => handleCloseTab(t)}>
                  <Icon name="x" size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div class="ide-breadcrumbs" aria-label="File path breadcrumbs">
        <button type="button" class="ide-crumb" onClick={() => setCrumbDir("")}>root</button>
        {pathParts.map((seg, i) => {
          const isLast = i === pathParts.length - 1;
          const folder = pathParts.slice(0, i + 1).join("/");
          return (
            <span class="ide-crumb-seg" key={folder}>
              <Icon name="chevron-right" size={12} class="faint shrink-0" />
              {isLast
                ? <span class="ide-crumb-cur">{seg}</span>
                : <button type="button" class="ide-crumb" onClick={() => setCrumbDir(folder)}>{seg}</button>}
            </span>
          );
        })}
        <span class="ide-crumb-badge faint xs">{lang.badge}</span>
      </div>

      {isMd && fileData && !fileData.binary && (
        <div class="ide-mdbar">
          <Segmented label="View as" value={showPreview ? "preview" : "source"}
            onChange={(v) => { setPreview(v === "preview"); if (line) selectLine(0); }}
            options={[["preview", "Preview"], ["source", "Source"]]} />
        </div>
      )}

      <div class="viewbody ide-viewbody">
        {img && <ImageView devId={devId} wsId={wsId} path={path} />}
        {!img && text.error && <ErrorBox msg={text.error} />}
        {!img && !fileData && text.loading && <Spinner />}
        {!img && fileData && (fileData.binary
          ? <div class="pad"><Notice>Binary file ({fmtSize(fileData.size)}). There is no preview for this type.</Notice></div>
          : showPreview
            ? (
              <div class="pad">
                <Markdown
                  text={localizeLinks(localizeImages(fileData.content, dirOf(path) ?? ""), dirOf(path) ?? "")}
                  img={(p, alt) => <WorkspaceImage devId={devId} wsId={wsId} path={p} alt={alt} />}
                  fileHref={(p) => href([...base, "files"], { view: "file", path: p, dir: dirOf(p) })} />
                {fileData.truncated && <p class="faint small">The file is long; only the first part is shown.</p>}
              </div>
            ) : (
              <CodeView
                key={path}
                file={fileData}
                line={line}
                onLine={selectLine}
                editable={writable}
                saving={saving}
                onSave={handleSave}
                onDirtyChange={(d) => {
                  if (d) pinTab(path);
                  setDirtyMap((m) => (m[path] === d ? m : { ...m, [path]: d }));
                }}
                onExplainReadOnly={() => setRoInfo(true)}
              />
            ))}
      </div>

      {drawerMode && (
        <Sheet title="Workspace Explorer" large scrollable onClose={() => setDrawerMode(null)}>
          <FileExplorerPanel devId={devId} wsId={wsId} base={base} route={fallbackRoute} status={status} initialMode={drawerMode} onSelectFile={() => setDrawerMode(null)} />
        </Sheet>
      )}

      {crumbDir !== null && (
        <Sheet title={crumbDir || "Workspace root"} onClose={() => setCrumbDir(null)}>
          {!crumbEntries ? <Spinner /> : (
            <div class="list">
              {crumbEntries.map((e) => {
                const target = crumbDir ? `${crumbDir}/${e.name}` : e.name;
                return e.type === "dir" ? (
                  <button type="button" class="item" key={target} onClick={() => setCrumbDir(target)}>
                    <span class="item-lead"><Icon name="folder" size={16} />{e.name}</span>
                    <Icon name="chevron-right" size={16} class="faint" />
                  </button>
                ) : (
                  <button type="button" class={"item" + (target === path ? " sel" : "")} key={target}
                    onClick={() => { setCrumbDir(null); switchTo(target); }}>
                    <span class="item-lead"><Icon name={fileIconName(e.name)} size={16} /><span class="truncate">{e.name}</span></span>
                    <span class="item-end">{fmtSize(e.size)}</span>
                  </button>
                );
              })}
              {crumbEntries.length === 0 && <p class="faint small pad">Empty folder.</p>}
            </div>
          )}
        </Sheet>
      )}

      {roInfo && <ReadOnlySheet caps={caps.data} capsError={caps.error} onClose={() => setRoInfo(false)} />}
    </div>
  );
}
