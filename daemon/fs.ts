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

export function clipboardFile(root: string, rel: string) {
  const file = resolveIn(root, rel, { forRead: true });
  const st = statSync(file);
  if (!st.isFile() || st.size > MAX_READ) throw new Error("Choose a file up to 512 KiB");
  const data = readFileSync(file);
  if (data.length > MAX_READ) throw new Error("File exceeds 512 KiB");
  return { data: data.toString("base64") };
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

export function writeFile(root: string, rel: string, data: Buffer | string, opts: { createOnly?: boolean; expectedMtime?: number; force?: boolean } = {}) {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  if (bytes.length > MAX_WRITE) throw new Error("file exceeds 2 MiB edit limit");
  const target = resolveWriteTarget(root, rel);
  if (opts.createOnly) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: "wx", mode: 0o644 });
    const after = statSync(target);
    return { path: rel, size: after.size, mtimeMs: after.mtimeMs };
  }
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
