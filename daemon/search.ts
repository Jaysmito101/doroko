import { lstat, readFile } from "node:fs/promises";
import { type FileList, breather, listFiles } from "./filelist.ts";
import { resolveIn } from "./policy.ts";

/**
 * Searching a workspace, by file name (find) and by text (grep). Both leave out what .gitignore leaves out, and both answer in pages: an
 * answer is never bigger than one page, and says where the next one starts.
 */

// ---------------- names ----------------
export type FindOpts = { dirs?: boolean; offset?: number; limit?: number };
const FIND_PAGE = 100;
/** The matches of the last search in a list, so that its next page does not search again. */
const ranked = new WeakMap<FileList, { key: string; out: string[] }>();
const folders = new WeakMap<FileList, string[]>();

async function foldersOf(list: FileList) {
  const known = folders.get(list);
  if (known) return known;
  const seen = new Set<string>(), pause = breather();
  for (const f of list.files) {
    await pause();
    for (let i = f.lastIndexOf("/"); i > 0; i = f.lastIndexOf("/", i - 1)) {
      const d = f.slice(0, i + 1);
      if (seen.has(d)) break; // its parents are known too
      seen.add(d);
    }
  }
  const out = [...seen];
  folders.set(list, out);
  return out;
}

/** Names that start with what was typed, then names that contain it, then paths that do; the shortest first in each. */
async function rank(list: FileList, q: string, dirs: boolean) {
  const key = (dirs ? "d" : "f") + q, needle = q.toLowerCase();
  const known = ranked.get(list);
  if (known?.key === key) return known.out;
  const groups: string[][] = [[], [], []], pause = breather();
  for (const names of dirs ? [await foldersOf(list), list.files] : [list.files]) {
    for (const p of names) {
      await pause();
      const low = p.toLowerCase();
      if (!low.includes(needle)) continue;
      const base = low.slice(low.lastIndexOf("/", low.length - 2) + 1);
      groups[base.startsWith(needle) ? 0 : base.includes(needle) ? 1 : 2]!.push(p);
    }
  }
  const out: string[] = [];
  for (const g of groups) { g.sort((a, b) => a.length - b.length); for (const p of g) out.push(p); await pause(); }
  ranked.set(list, { key, out });
  return out;
}

/** Really there, a real file or folder (never a link), and inside the workspace. Git also lists files that were deleted but not committed. */
async function present(root: string, rel: string) {
  try {
    const s = await lstat(resolveInPlain(root, rel));
    return rel.endsWith("/") ? s.isDirectory() : s.isFile();
  } catch { return false; }
}
function resolveInPlain(root: string, rel: string) {
  resolveIn(root, rel, { forRead: true }); // throws when it leads outside, or to a protected place
  return `${root}/${rel.replace(/\/$/, "")}`;
}

/** Case-insensitive path search. Folders (with `dirs`) end with "/". `next` is the offset of the following page, absent on the last one. */
export async function find(root: string, q: string, opts: FindOpts = {}) {
  const offset = opts.offset ?? 0, limit = opts.limit ?? FIND_PAGE;
  let list = await listFiles(root, { later: offset > 0 });
  let all = await rank(list, q, !!opts.dirs);
  if (!all.length && !offset) { // maybe it was only just created
    const again = await listFiles(root, { fresh: true });
    if (again !== list) { list = again; all = await rank(list, q, !!opts.dirs); }
  }
  const results: string[] = [];
  let at = offset;
  while (results.length < limit && at < all.length) {
    const some = all.slice(at, at + limit - results.length);
    const there = await Promise.all(some.map((p) => present(root, p)));
    some.forEach((p, i) => { if (there[i]) results.push(p); });
    at += some.length;
  }
  const more = at < all.length;
  return { q, results, total: all.length, ...(more ? { next: at } : {}), capped: more || list.capped };
}

// ---------------- text ----------------
/** Where a page ended: the file, and the last line of it that was handled. */
export type GrepCursor = { path: string; line: number };
export type GrepOpts = { q: string; caseSensitive?: boolean; regex?: boolean; wholeWord?: boolean; include?: string; limit?: number; after?: GrepCursor };
export type GrepHit = { path: string; line: number; col: number; len: number; text: string };
/** As a cursor's line: that file is finished. */
const WHOLE_FILE = 1_000_000_000;

function globToRegex(pat: string): RegExp {
  const clean = pat.trim().replace(/^\/+|\/+$/g, "");
  let body = "";
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (ch === "*" && clean[i + 1] === "*") {
      if (clean[i + 2] === "/") { body += "(?:.*/)?"; i += 2; }
      else { body += ".*"; i++; }
    } else if (ch === "*") body += "[^/]*";
    else if (ch === "?") body += "[^/]";
    else body += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // If pattern has no slash, match either basename or anywhere as a folder/segment; otherwise match relative path from root.
  const prefix = clean.includes("/") ? "^" : "(?:^|/)";
  const suffix = pat.trim().endsWith("/") ? "/.*$" : "(?:/.*)?$";
  return new RegExp(prefix + body + suffix, "i");
}

function buildPathFilter(include?: string): (rel: string) => boolean {
  if (!include?.trim()) return () => true;
  const pos: RegExp[] = [], neg: RegExp[] = [];
  for (const raw of include.split(",")) {
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith("!") && t.length > 1) neg.push(globToRegex(t.slice(1)));
    else if (!t.startsWith("!")) pos.push(globToRegex(t));
  }
  return (rel) => {
    if (neg.some((r) => r.test(rel))) return false;
    return pos.length === 0 || pos.some((r) => r.test(rel));
  };
}

function buildLineRegex(opts: GrepOpts): RegExp {
  let src = opts.regex ? opts.q : opts.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (opts.wholeWord) src = `(?<![A-Za-z0-9_])(?:${src})(?![A-Za-z0-9_])`;
  try {
    return new RegExp(src, opts.caseSensitive ? "" : "i");
  } catch (e) {
    throw new Error(`invalid regular expression: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const MAX_GREP_BYTES = 1024 * 1024;
/** One page works at most this long, then answers with what it has: a rare word in a huge workspace shows progress instead of hanging. */
const PAGE_MS = 1_500;
/** A dashboard from before pages asks once and shows only that answer. */
const OLD = { hits: 500, perFile: 25, ms: 10_000 };
const READ_AT_ONCE = 16;

async function readText(root: string, rel: string): Promise<string | null> {
  try {
    const full = resolveIn(root, rel, { forRead: true });
    const st = await lstat(full);
    if (!st.isFile() || st.size === 0 || st.size > MAX_GREP_BYTES) return null;
    const buf = await readFile(full);
    return buf.subarray(0, 8000).includes(0) ? null : buf.toString("utf8"); // null: binary
  } catch { return null; }
}

function toHit(path: string, line: number, lineText: string, col: number, len: number): GrepHit {
  const clean = lineText.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  // Keep the match visible if the line is very long
  const from = clean.length > 300 && col > 120 ? Math.max(0, col - 80) : 0;
  const text = (from > 0 ? "…" : "") + clean.slice(from, from + 300);
  const shown = Math.max(0, from > 0 ? col - from + 1 : col);
  return { path, line, col: shown, len: Math.min(len, Math.max(0, text.length - shown)), text };
}

/**
 * Search text files. Secret files, binaries, links and files over 1 MB are skipped. `next` (the `after` of the following page) is absent
 * once everything was searched; a page can hold few hits, or none, and still have a next one. `searched` of `of` files are done.
 */
export async function grep(root: string, opts: GrepOpts) {
  const re = buildLineRegex(opts);
  const keepPath = buildPathFilter(opts.include);
  const paged = opts.limit !== undefined || opts.after !== undefined;
  const limit = opts.limit ?? (paged ? 100 : OLD.hits), until = Date.now() + (paged ? PAGE_MS : OLD.ms);
  const { files: all, capped } = await listFiles(root, { later: !!opts.after });
  const hits: GrepHit[] = [], files = new Set<string>(), pause = breather();
  let skipped = false, next: GrepCursor | undefined;

  let at = 0;
  if (opts.after) { // the first file that is not before the cursor's
    let hi = all.length;
    while (at < hi) { const mid = (at + hi) >> 1; if (all[mid]! < opts.after.path) at = mid + 1; else hi = mid; }
  }
  search: while (at < all.length) {
    const group: number[] = [];
    while (at < all.length && group.length < READ_AT_ONCE) { await pause(); if (keepPath(all[at]!)) group.push(at); at++; }
    const texts = await Promise.all(group.map((n) => readText(root, all[n]!)));
    for (const [g, n] of group.entries()) {
      const rel = all[n]!;
      const text = texts[g];
      const from = opts.after?.path === rel ? opts.after.line : 0;
      if (text && from < WHOLE_FILE && (opts.regex || re.test(text))) { // plain words: most files are ruled out in one go
        const lines = text.split(/\r?\n/);
        let inFile = 0;
        for (let i = from; i < lines.length; i++) {
          await pause();
          const m = re.exec(lines[i]!);
          if (!m || m[0].length === 0) continue;
          files.add(rel);
          hits.push(toHit(rel, i + 1, lines[i]!, m.index, m[0].length));
          if (hits.length >= limit) { next = { path: rel, line: i + 1 }; at = n; break search; }
          if (!paged && ++inFile >= OLD.perFile) { skipped = true; break; }
        }
      }
      if (Date.now() > until && (g < group.length - 1 || at < all.length)) { next = { path: rel, line: WHOLE_FILE }; at = n + 1; break search; }
    }
  }
  return { hits, files: files.size, totalHits: hits.length, truncated: !!next || skipped || capped, ...(next ? { next } : {}), searched: at, of: all.length };
}
