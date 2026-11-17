import { readdirSync, watch } from "node:fs";
import { join } from "node:path";
import { MAX_WATCH } from "../shared/protocol.ts";
import * as workspaces from "./workspaces.ts";

/**
 * Watches the workspaces a dashboard is currently looking at and reports "something changed" (never what). The server decides which
 * workspaces to watch; nothing is watched when no dashboard is open. Roots go through the workspace policy check every time, so a
 * folder that was removed from the allowed roots is not watched. Failures are silent: the dashboard still refreshes on a slow timer.
 */
type Emit = (ws: string, ev: "fs" | "git" | "chat" | "continuous" | "notes") => void;
type Entry = { watcher: { close(): void }; root: string; fs: boolean; git: boolean; timer?: ReturnType<typeof setTimeout> };
const active = new Map<string, Entry>();
const DEBOUNCE_MS = 400;

/** Folders that are huge and never interesting to watch. */
const HEAVY = new Set(["node_modules", ".venv", "venv", "__pycache__", "target", "dist", "build", ".next", ".cache", ".gradle", ".idea", "vendor"]);

/**
 * A bounded watcher for platforms where "recursive" means one OS watch per folder (Linux inotify). A repository with node_modules
 * can have tens of thousands of folders, which would use up the machine's small inotify budget and break other programs, so this
 * watches the workspace folder, its ordinary sub-folders (not the heavy ones, not .git beyond its top level and branch folder), and
 * stops adding at `limit`. New folders that appear are picked up. Names are reported relative to the workspace root.
 */
export function watchTree(root: string, onEvent: (type: string, rel: string) => void, limit = 300, maxDepth = 6): { close(): void; count(): number } {
  const watchers = new Map<string, { close(): void }>();
  let closed = false;
  const add = (dir: string, rel: string, depth: number) => {
    if (closed || watchers.size >= limit || watchers.has(dir)) return;
    try {
      const w = watch(dir, { persistent: false }, (type, name) => {
        if (closed) return;
        const r = name ? (rel ? rel + "/" + name : String(name)) : rel;
        onEvent(type, r);
        if (type === "rename" && name && depth < maxDepth) descend(join(dir, String(name)), r, depth + 1); // a new folder may have appeared
      });
      w.on("error", () => { try { w.close(); } catch { /* gone */ } watchers.delete(dir); });
      watchers.set(dir, w);
    } catch { return; }
    if (depth >= maxDepth) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink() || HEAVY.has(e.name)) continue;
      if (e.name === ".git") { if (depth === 0) addGit(join(dir, ".git")); continue; }
      add(join(dir, e.name), rel ? rel + "/" + e.name : e.name, depth + 1);
    }
  };
  const descend = (dir: string, rel: string, depth: number) => {
    try { if (!readdirSync(dir, { withFileTypes: true }) || HEAVY.has(rel.split("/").pop() ?? "")) return; } catch { return; } // not a folder (a file was created)
    add(dir, rel, depth);
  };
  // .git: HEAD, index, MERGE_HEAD ... live in its top level; branch tips in refs/heads (and refs/remotes for fetches)
  const addGit = (git: string) => {
    for (const [sub, rel] of [["", ".git"], ["refs", ".git/refs"], ["refs/heads", ".git/refs/heads"], ["refs/remotes", ".git/refs/remotes"]] as const) {
      const dir = sub ? join(git, ...sub.split("/")) : git;
      if (closed || watchers.size >= limit || watchers.has(dir)) continue;
      try {
        const w = watch(dir, { persistent: false }, (type, name) => { if (!closed) onEvent(type, name ? rel + "/" + name : rel); });
        w.on("error", () => { try { w.close(); } catch { /* gone */ } watchers.delete(dir); });
        watchers.set(dir, w);
      } catch { /* no such folder yet */ }
    }
  };
  add(root, "", 0);
  return { close() { closed = true; for (const w of watchers.values()) { try { w.close(); } catch { /* gone */ } } watchers.clear(); }, count: () => watchers.size };
}

/** What a path under the workspace means: `null` = ignore, "git" = repository state, "fs" = working files. */
export function classify(rel: string): "fs" | "git" | null {
  const p = rel.split("\\").join("/");
  if (p === ".git" || p.startsWith(".git/")) {
    const q = p.slice(5);
    if (/^(objects|logs|hooks|lfs|info|modules)(\/|$)/.test(q) || q.endsWith(".lock") || q.startsWith("gc.") || q.startsWith("FETCH_HEAD")) return null; // housekeeping noise
    return "git"; // HEAD, index, refs/**, MERGE_HEAD, rebase-*, packed-refs ...
  }
  if (p.startsWith("node_modules/") || p.includes("/node_modules/")) return null;
  return "fs";
}

function start(id: string, emit: Emit): Entry | null {
  let root: string;
  try { root = workspaces.get(id).path; } catch { return null; }
  const flush = () => {
    const e = active.get(id); if (!e) return;
    e.timer = undefined;
    const { fs, git } = e; e.fs = e.git = false;
    if (git) emit(id, "git");
    if (fs) emit(id, "fs");
  };
  const onEvent = (_t: string, name: string | Buffer | null) => {
    const e = active.get(id); if (!e) return;
    const kind = name ? classify(String(name)) : "fs";
    if (!kind) return;
    e[kind] = true;
    e.timer ??= setTimeout(flush, DEBOUNCE_MS);
  };
  let watcher: { close(): void };
  if (process.platform === "linux") {
    watcher = watchTree(root, (t, rel) => onEvent(t, rel)); // bounded: see watchTree
  } else {
    // Windows and macOS watch a whole tree with one cheap OS handle
    try { const w = watch(root, { recursive: true, persistent: false }, onEvent); w.on("error", () => stop(id)); watcher = w; }
    catch { try { const w = watch(root, { persistent: false }, onEvent); w.on("error", () => stop(id)); watcher = w; } catch { return null; } }
  }
  const entry: Entry = { watcher, root, fs: false, git: false };
  active.set(id, entry);
  return entry;
}

function stop(id: string) {
  const e = active.get(id); if (!e) return;
  clearTimeout(e.timer);
  try { e.watcher.close(); } catch {}
  active.delete(id);
}

let wanted = new Set<string>();
let sink: Emit | null = null;
const eventTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Something other than the files changed in a workspace a dashboard has open (e.g. a chat reply grew). Coalesced to a few per second. */
export function notify(ws: string, ev: "chat" | "continuous" | "notes") {
  const key = `${ws}:${ev}`;
  if (!sink || !wanted.has(ws) || eventTimers.has(key)) return;
  eventTimers.set(key, setTimeout(() => { eventTimers.delete(key); if (wanted.has(ws)) sink?.(ws, ev); }, 250));
}

/** Make the set of watched workspaces exactly `ids`. */
export function setWatched(ids: string[], emit: Emit) {
  const want = new Set(ids.slice(0, MAX_WATCH));
  wanted = want; sink = emit;
  for (const id of [...active.keys()]) if (!want.has(id)) stop(id);
  for (const id of want) if (!active.has(id)) start(id, emit);
}

export const stopAll = () => { wanted = new Set(); sink = null; for (const id of [...active.keys()]) stop(id); };
