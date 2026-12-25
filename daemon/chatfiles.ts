import { closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "../shared/agentchat.ts";

/**
 * Files (anything but pictures) attached to a message. They are written to this device's temporary folder, as they are, and the agent is
 * told where: nothing here opens or runs them. Layout: <tmp>/doroko-files-XXXXXX/<upload id>/<name>.
 */
export type ChatFile = { id: string; path: string; name: string; size: number };
const PREFIX = "doroko-files-", ID = /^[0-9a-f]{16}$/, KEEP_MS = 7 * 86_400_000, STALLED_MS = 5 * 60_000, MAX_PENDING = 8;
const PART = ".part"; // cleanName never makes this name

/** A fresh private folder for each run of the daemon: the name cannot be guessed, so nobody else on the machine can prepare it. */
let own = "";
const home = () => (own && existsSync(own) ? own : (own = mkdtempSync(join(tmpdir(), PREFIX))));
/** This and earlier runs' folders, only if they are real folders of this user. */
function homes(): string[] {
  const uid = process.getuid?.();
  try {
    return readdirSync(tmpdir()).filter((d) => d.startsWith(PREFIX)).map((d) => join(tmpdir(), d))
      .filter((d) => { try { const s = lstatSync(d); return s.isDirectory() && (uid === undefined || s.uid === uid); } catch { return false; } });
  } catch { return []; }
}

/** A name that is safe as a file on every system and inside the agent's instructions. */
export function cleanName(name: string): string {
  let n = (name.split(/[\\/]/).pop() ?? "").replace(/[\p{C}\p{Zl}\p{Zp}<>:"|?*`]/gu, "_").replace(/^[. ]+|[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = "_" + n;
  if (n.length > 100) { const ext = /\.[^.]{1,12}$/.exec(n)?.[0] ?? ""; n = n.slice(0, 100 - ext.length) + ext; }
  return n || "file";
}

type Pending = { dir: string; name: string; total: number; got: Set<number>; at: number };
const pending = new Map<string, Pending>();
const drop = (id: string, p: Pending) => { pending.delete(id); rmSync(p.dir, { recursive: true, force: true }); };

/** One piece of a file, in any order. Every piece but the last is exactly LIMITS.fileChunk bytes, so each has its place. */
export function receive(id: string, name: string, seq: number, total: number, data: string): { done: boolean; id?: string; size?: number } {
  if (!ID.test(id)) throw new Error("bad upload id");
  const now = Date.now();
  for (const [k, p] of pending) if (now - p.at > STALLED_MS) drop(k, p);
  let p = pending.get(id);
  if (!p) {
    if (pending.size >= MAX_PENDING) throw new Error("too many uploads in progress");
    if (find(id)) throw new Error("that upload already exists");
    prune(now);
    const dir = join(home(), id);
    mkdirSync(dir, { mode: 0o700 });
    p = { dir, name: cleanName(name), total, got: new Set(), at: now }; pending.set(id, p);
  }
  const buf = Buffer.from(data, "base64"), last = seq === total - 1;
  if (total !== p.total || seq < 0 || seq >= total || (last ? buf.length > LIMITS.fileChunk || (!buf.length && total > 1) : buf.length !== LIMITS.fileChunk) || seq * LIMITS.fileChunk + buf.length > LIMITS.fileBytes) {
    drop(id, p); throw new Error("bad upload piece, or the file is too large");
  }
  const part = join(p.dir, PART);
  if (!p.got.has(seq)) {
    try {
      const fd = openSync(part, existsSync(part) ? "r+" : "wx", 0o600);
      try {
        for (let n = 0; n < buf.length;) n += writeSync(fd, buf, n, buf.length - n, seq * LIMITS.fileChunk + n);
        if (last) ftruncateSync(fd, Math.max(seq * LIMITS.fileChunk + buf.length, 0));
      } finally { closeSync(fd); }
    } catch (e) { drop(id, p); throw e; }
    p.got.add(seq);
  }
  p.at = now;
  if (p.got.size < total) return { done: false };
  pending.delete(id);
  const file = join(p.dir, p.name);
  renameSync(part, file);
  return { done: true, id, size: statSync(file).size };
}

function find(id: string): ChatFile | null {
  if (!ID.test(id)) return null;
  for (const h of homes()) {
    const dir = join(h, id);
    try {
      const name = readdirSync(dir).find((n) => n !== PART), path = name && join(dir, name), s = path && lstatSync(path);
      if (name && path && s && s.isFile()) return { id, path, name, size: s.size };
    } catch { /* not in this one */ }
  }
  return null;
}
export function chatFile(id: string): ChatFile {
  const f = pending.has(id) ? null : find(id);
  if (!f) throw new Error("an attached file is no longer on this device; attach it again");
  return f;
}
export function removeFile(id: string) {
  if (ID.test(id)) for (const h of homes()) rmSync(join(h, id), { recursive: true, force: true });
}
/** Files are temporary: a week after they were sent they go. */
export function prune(now = Date.now()): number {
  let gone = 0;
  for (const h of homes()) {
    try {
      for (const id of readdirSync(h)) {
        const dir = join(h, id);
        if (!ID.test(id) || pending.has(id) || !lstatSync(dir).isDirectory() || now - lstatSync(dir).mtimeMs < KEEP_MS) continue;
        rmSync(dir, { recursive: true, force: true }); gone++;
      }
      if (h !== own && !readdirSync(h).length) rmdirSync(h);
    } catch { /* in use, or already gone */ }
  }
  return gone;
}
