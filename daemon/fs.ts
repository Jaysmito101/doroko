import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isSecretName, resolveIn } from "./policy.ts";

const MAX_READ = 512 * 1024;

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
  if (head.includes(0)) return { path: rel, binary: true, size: st.size, content: "" };
  const truncated = buf.length > MAX_READ;
  return { path: rel, binary: false, size: st.size, truncated, content: buf.subarray(0, MAX_READ).toString("utf8") };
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
