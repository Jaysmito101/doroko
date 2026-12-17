import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renameRetrying } from "./atomicfile.ts";
import { isSecretName, resolveIn, resolveWriteTarget } from "./policy.ts";

const MAX_READ = 512 * 1024;
export const MAX_WRITE = 2 * 1024 * 1024;

export const TREE_LIMIT = 2000;
export function tree(root: string, rel: string) {
  const dir = rel ? resolveIn(root, rel) : root;
  if (!statSync(dir).isDirectory()) throw new Error("not a directory");
  // Names and kinds come from the directory listing itself; only the entries that are actually returned are stat'ed (for their size),
  // so a folder with tens of thousands of files stays cheap.
  const all: { name: string; dir: boolean }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || isSecretName(e.name) || e.isSymbolicLink()) continue;
    all.push({ name: e.name, dir: e.isDirectory() });
  }
  all.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  const entries: { name: string; type: "dir" | "file"; size: number }[] = [];
  for (const e of all.slice(0, TREE_LIMIT)) {
    if (e.dir) { entries.push({ name: e.name, type: "dir", size: 0 }); continue; }
    try { entries.push({ name: e.name, type: "file", size: statSync(join(dir, e.name)).size }); } catch { /* vanished meanwhile */ }
  }
  return { path: rel, entries, total: all.length };
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "target", ".next", ".venv", "venv", "__pycache__", ".cache"]);

/** Case-insensitive path search. Bounded (depth, visited files, results); never follows symlinks. */
export function find(root: string, q: string, dirs = false) {
  const needle = q.toLowerCase(), out: string[] = [];
  let visited = 0;
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 8 || out.length >= 100 || visited > 30000) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isSymbolicLink() || isSecretName(e.name)) continue;
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (dirs && r.toLowerCase().includes(needle)) { out.push(r + "/"); if (out.length >= 100) return; } // folders end with "/"
        walk(join(dir, e.name), r, depth + 1); continue;
      }
      if (++visited > 30000) return;
      if (r.toLowerCase().includes(needle)) { out.push(r); if (out.length >= 100) return; }
    }
  };
  walk(root, "", 0);
  if (dirs) { // for autocomplete: names that start with what was typed first, then shorter paths
    const base = (p: string) => p.replace(/\/$/, "").split("/").pop()!.toLowerCase();
    out.sort((a, b) => Number(base(b).startsWith(needle)) - Number(base(a).startsWith(needle)) || a.length - b.length);
  }
  return { q, results: out, capped: out.length >= 100 || visited > 30000 };
}

export function read(root: string, rel: string) {
  const f = resolveIn(root, rel, { forRead: true });
  const st = statSync(f);
  if (!st.isFile()) throw new Error("not a file");
  const buf = readFileSync(f);
  const head = buf.subarray(0, 8000);
  if (head.includes(0)) return { path: rel, binary: true, size: st.size, mtimeMs: st.mtimeMs, content: "" };
  const truncated = buf.length > MAX_READ;
  return { path: rel, binary: false, size: st.size, mtimeMs: st.mtimeMs, truncated, content: buf.subarray(0, MAX_READ).toString("utf8") };
}

// ---------------- workspace grep (Git & non-Git) ----------------
export type GrepOpts = { q: string; caseSensitive?: boolean; regex?: boolean; wholeWord?: boolean; include?: string };
export type GrepHit = { path: string; line: number; col: number; len: number; text: string };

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

async function listSearchFiles(root: string): Promise<string[]> {
  if (existsSync(join(root, ".git"))) {
    try {
      const p = Bun.spawn(["git", "ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, stdout: "pipe", stderr: "ignore" });
      const buf = await new Response(p.stdout).arrayBuffer();
      if ((await p.exited) === 0) {
        return new TextDecoder().decode(buf).split("\0").filter(Boolean);
      }
    } catch { /* fall back to directory walk */ }
  }
  const out: string[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 12 || out.length >= 30_000) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isSymbolicLink() || isSecretName(e.name)) continue;
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), r, depth + 1); continue; }
      out.push(r);
      if (out.length >= 30_000) return;
    }
  };
  walk(root, "", 0);
  return out;
}

const MAX_GREP_BYTES = 1024 * 1024;
const MAX_GREP_HITS = 500;
const MAX_GREP_PER_FILE = 25;

/** Search text files across the workspace (both Git and non-Git). Secret files, binaries, and symlinks are skipped. */
export async function grep(root: string, opts: GrepOpts) {
  const re = buildLineRegex(opts);
  const keepPath = buildPathFilter(opts.include);
  const candidates = await listSearchFiles(root);
  const hits: GrepHit[] = [];
  const files = new Set<string>();
  let truncated = false;

  for (const rel of candidates) {
    if (hits.length >= MAX_GREP_HITS) { truncated = true; break; }
    if (rel.split("/").some((part) => part === ".git" || isSecretName(part))) continue;
    if (!keepPath(rel)) continue;
    let full: string;
    try { full = resolveIn(root, rel, { forRead: true }); } catch { continue; }
    let buf: Buffer;
    try {
      const st = statSync(full);
      if (!st.isFile() || st.size === 0 || st.size > MAX_GREP_BYTES) continue;
      buf = readFileSync(full);
    } catch { continue; }
    if (buf.subarray(0, 8000).includes(0)) continue; // binary
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    let fileHits = 0;
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      const m = re.exec(lineText);
      if (!m || m[0].length === 0) continue;
      files.add(rel);
      const col = m.index;
      const len = m[0].length;
      const clean = lineText.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
      // Keep match visible if the line is very long
      let sliceStart = 0;
      if (clean.length > 300 && col > 120) sliceStart = Math.max(0, col - 80);
      const shown = (sliceStart > 0 ? "…" : "") + clean.slice(sliceStart, sliceStart + 300);
      const shownCol = sliceStart > 0 ? col - sliceStart + 1 : col;
      hits.push({ path: rel, line: i + 1, col: Math.max(0, shownCol), len: Math.min(len, Math.max(0, shown.length - Math.max(0, shownCol))), text: shown });
      fileHits++;
      if (hits.length >= MAX_GREP_HITS) { truncated = true; break; }
      if (fileHits >= MAX_GREP_PER_FILE) { truncated = true; break; }
    }
  }
  return { hits, files: files.size, totalHits: hits.length, truncated };
}

// ---------------- guarded write / mkdir / rename / delete ----------------
type UploadEntry = { chunks: (string | undefined)[]; received: number; bytes: number; at: number };
const uploads = new Map<string, UploadEntry>();

function pruneUploads() {
  const cutoff = Date.now() - 5 * 60_000;
  for (const [k, v] of uploads) if (v.at < cutoff) uploads.delete(k);
}

export function writeUpload(wsId: string, uploadId: string, seq: number, total: number, data: string) {
  pruneUploads();
  const key = `${wsId}:${uploadId}`;
  let entry = uploads.get(key);
  if (!entry) {
    if (uploads.size >= 16) throw new Error("too many concurrent file uploads");
    entry = { chunks: Array(total).fill(undefined), received: 0, bytes: 0, at: Date.now() };
    uploads.set(key, entry);
  }
  if (entry.chunks.length !== total) throw new Error("upload chunk count mismatch");
  if (entry.chunks[seq] === undefined) {
    entry.received++;
    entry.bytes += Math.ceil((data.length * 3) / 4);
    if (entry.bytes > MAX_WRITE + 4096) { uploads.delete(key); throw new Error("file exceeds 2 MiB edit limit"); }
  }
  entry.chunks[seq] = data;
  entry.at = Date.now();
  return { received: entry.received, total };
}

export function takeWriteUpload(wsId: string, uploadId: string): Buffer {
  const key = `${wsId}:${uploadId}`;
  const entry = uploads.get(key);
  if (!entry) throw new Error("upload expired or missing");
  if (entry.received !== entry.chunks.length) throw new Error("upload incomplete");
  uploads.delete(key);
  const buf = Buffer.from(entry.chunks.join(""), "base64");
  if (buf.length > MAX_WRITE) throw new Error("file exceeds 2 MiB edit limit");
  return buf;
}

function randomTmpSuffix() {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function writeFile(root: string, rel: string, data: Buffer | string, opts: { expectedMtime?: number; force?: boolean } = {}) {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  if (bytes.length > MAX_WRITE) throw new Error("file exceeds 2 MiB edit limit");
  const target = resolveWriteTarget(root, rel);
  let mode = 0o644;
  if (existsSync(target)) {
    const st = statSync(target);
    if (!st.isFile()) throw new Error("target exists and is not a file");
    if (opts.expectedMtime !== undefined && !opts.force && Math.abs(st.mtimeMs - opts.expectedMtime) > 500) {
      throw new Error("file changed on disk since it was opened");
    }
    mode = st.mode & 0o777;
  } else {
    mkdirSync(dirname(target), { recursive: true });
  }
  const tmp = join(dirname(target), `.doroko-write-${randomTmpSuffix()}.tmp`);
  try {
    writeFileSync(tmp, bytes, { mode });
    renameRetrying(tmp, target);
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw e;
  }
  const after = statSync(target);
  return { path: rel, size: after.size, mtimeMs: after.mtimeMs };
}

export function mkdir(root: string, rel: string) {
  const target = resolveWriteTarget(root, rel);
  if (existsSync(target)) {
    if (statSync(target).isDirectory()) return { path: rel };
    throw new Error("a file already exists at that path");
  }
  mkdirSync(target, { recursive: true });
  return { path: rel };
}

export function renamePath(root: string, from: string, to: string) {
  const realFrom = resolveIn(root, from, { forRead: true });
  const targetTo = resolveWriteTarget(root, to);
  if (existsSync(targetTo)) throw new Error("destination already exists");
  mkdirSync(dirname(targetTo), { recursive: true });
  renameRetrying(realFrom, targetTo);
  return { from, to };
}

export function deletePath(root: string, rel: string) {
  const target = resolveIn(root, rel, { forRead: true });
  const lst = lstatSync(target);
  if (lst.isSymbolicLink()) throw new Error("refusing to delete symlink");
  if (lst.isDirectory()) rmSync(target, { recursive: true, force: false });
  else unlinkSync(target);
  return { path: rel };
}

export const IMAGE_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif", svg: "image/svg+xml",
};
/** base64 inflates by a third and the websocket carries at most 4 MB per message. */
export const MAX_IMAGE = 2.5 * 1024 * 1024;
/** Bigger images (a full-screen screenshot is often 3 to 8 MB) are sent in pieces of this many bytes, a multiple of 3 so the base64 pieces join cleanly. */
export const IMAGE_CHUNK = 3 * 699_050;
/** Above this even the pieced transfer is refused. */
export const MAX_IMAGE_TOTAL = 24 * 1024 * 1024;

/**
 * An image file as base64, for preview. Image extensions only (this is not a general file download): the same path rules and
 * secret-file protections as every read. SVG is shown by the browser as an <img>, where scripts never run.
 */
export function raw(root: string, rel: string, offset?: number) {
  const mime = IMAGE_MIME[(rel.split(".").pop() ?? "").toLowerCase()];
  if (!mime) throw new Error("only image files can be previewed");
  const f = resolveIn(root, rel, { forRead: true });
  const st = statSync(f);
  if (!st.isFile()) throw new Error("not a file");
  if (offset !== undefined) { // one piece of a large image
    if (st.size > MAX_IMAGE_TOTAL) return { path: rel, mime, size: st.size, tooLarge: true, data: "" };
    const want = Math.max(0, Math.min(IMAGE_CHUNK, st.size - offset));
    const buf = Buffer.alloc(want);
    const fd = openSync(f, "r");
    try { const n = want ? readSync(fd, buf, 0, want, offset) : 0; return { path: rel, mime, size: st.size, tooLarge: false, data: buf.subarray(0, n).toString("base64") }; } finally { closeSync(fd); }
  }
  if (st.size > MAX_IMAGE) return { path: rel, mime, size: st.size, tooLarge: true, data: "" };
  return { path: rel, mime, size: st.size, tooLarge: false, data: readFileSync(f).toString("base64") };
}
