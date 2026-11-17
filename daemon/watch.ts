import { watch, type FSWatcher } from "node:fs";
import { MAX_WATCH } from "../shared/protocol.ts";
import * as workspaces from "./workspaces.ts";

/**
 * Watches the workspaces a dashboard is currently looking at and reports "something changed" (never what). The server decides which
 * workspaces to watch; nothing is watched when no dashboard is open. Roots go through the workspace policy check every time, so a
 * folder that was removed from the allowed roots is not watched. Failures are silent: the dashboard still refreshes on a slow timer.
 */
type Emit = (ws: string, ev: "fs" | "git" | "chat") => void;
type Entry = { watcher: FSWatcher; root: string; fs: boolean; git: boolean; timer?: ReturnType<typeof setTimeout> };
const active = new Map<string, Entry>();
const DEBOUNCE_MS = 400;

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
  let watcher: FSWatcher;
  try { watcher = watch(root, { recursive: true, persistent: false }, onEvent); }
  catch { try { watcher = watch(root, { persistent: false }, onEvent); } catch { return null; } } // no recursive support: top level only
  watcher.on("error", () => stop(id));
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
const chatTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Something other than the files changed in a workspace a dashboard has open (e.g. a chat reply grew). Coalesced to a few per second. */
export function notify(ws: string, ev: "chat") {
  if (!sink || !wanted.has(ws) || chatTimers.has(ws)) return;
  chatTimers.set(ws, setTimeout(() => { chatTimers.delete(ws); if (wanted.has(ws)) sink?.(ws, ev); }, 250));
}

/** Make the set of watched workspaces exactly `ids`. */
export function setWatched(ids: string[], emit: Emit) {
  const want = new Set(ids.slice(0, MAX_WATCH));
  wanted = want; sink = emit;
  for (const id of [...active.keys()]) if (!want.has(id)) stop(id);
  for (const id of want) if (!active.has(id)) start(id, emit);
}

export const stopAll = () => { wanted = new Set(); sink = null; for (const id of [...active.keys()]) stop(id); };
