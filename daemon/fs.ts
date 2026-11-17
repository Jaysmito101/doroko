import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isSecretName, resolveIn } from "./policy.ts";

const MAX_READ = 512 * 1024;

export function tree(root: string, rel: string) {
  const dir = rel ? resolveIn(root, rel) : root;
  if (!statSync(dir).isDirectory()) throw new Error("not a directory");
  const entries: { name: string; type: "dir" | "file"; size: number }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || isSecretName(e.name) || e.isSymbolicLink()) continue;
    try {
      const st = statSync(join(dir, e.name));
      entries.push({ name: e.name, type: st.isDirectory() ? "dir" : "file", size: st.isDirectory() ? 0 : st.size });
    } catch {}
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return { path: rel, entries: entries.slice(0, 2000) };
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "target", ".next", ".venv", "venv", "__pycache__", ".cache"]);

/** Case-insensitive path search. Bounded (depth, visited files, results); never follows symlinks. */
export function find(root: string, q: string) {
  const needle = q.toLowerCase(), out: string[] = [];
  let visited = 0;
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 8 || out.length >= 100 || visited > 30000) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isSymbolicLink() || isSecretName(e.name)) continue;
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), r, depth + 1); continue; }
      if (++visited > 30000) return;
      if (r.toLowerCase().includes(needle)) { out.push(r); if (out.length >= 100) return; }
    }
  };
  walk(root, "", 0);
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

const IMAGE_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif", svg: "image/svg+xml",
};
/** base64 inflates by a third and the websocket carries at most 4 MB per message. */
export const MAX_IMAGE = 2.5 * 1024 * 1024;

/**
 * An image file as base64, for preview. Image extensions only (this is not a general file download): the same path rules and
 * secret-file protections as every read. SVG is shown by the browser as an <img>, where scripts never run.
 */
export function raw(root: string, rel: string) {
  const mime = IMAGE_MIME[(rel.split(".").pop() ?? "").toLowerCase()];
  if (!mime) throw new Error("only image files can be previewed");
  const f = resolveIn(root, rel, { forRead: true });
  const st = statSync(f);
  if (!st.isFile()) throw new Error("not a file");
  if (st.size > MAX_IMAGE) return { path: rel, mime, size: st.size, tooLarge: true, data: "" };
  return { path: rel, mime, size: st.size, tooLarge: false, data: readFileSync(f).toString("base64") };
}
