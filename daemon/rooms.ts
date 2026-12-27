import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, closeSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { ROOM, type RoomFile } from "../shared/desk.ts";
import { IMAGE_MIME } from "./fs.ts";
import * as fsx from "./fs.ts";
import { inDeny, isSecretName, resolveIn, resolveWriteTarget } from "./policy.ts";

/**
 * A room: the folder one agent (daemon/desks.ts) keeps for itself, for lists, tables, pictures and small experiments. It is never one
 * of the person's workspaces: it is in no list of them, no name leads to it, and it lies outside every project. The agent reaches it only through
 * the few actions below and what it runs in roomrun.ts, none of which can leave the folder. Helpers work in the person's workspaces, never here.
 */
const ID = /^[0-9a-f]{16}$/;
const base = () => join(homedir(), ".doroko-agents");

const pathOf = (persona: string) => { if (!ID.test(persona)) throw new Error("unknown agent"); return join(base(), persona); };
export const hasRoom = (persona: string) => existsSync(pathOf(persona));
export function roomOf(persona: string): string {
  const dir = pathOf(persona);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink() || inDeny(dir)) throw new Error("its folder is in a protected location");
  return dir;
}
/** Plain names only. Dot files and the like are out: a coding agent opened in here by the person must not find settings it would act on. */
export function roomPath(raw: string): string {
  const p = raw.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, ""), parts = p.split("/");
  if (!p || p.length > 200 || parts.length > 6) throw new Error("use a short path such as lists/books.md");
  for (const x of parts) {
    if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _.,()+@&'-]*$/u.test(x) || /[. ]$/.test(x) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(x)) throw new Error(`"${x.slice(0, 40)}" is not a usable name: letters, digits, spaces, and . _ - only, not starting with a dot`);
    if (/^opencode\.jsonc?$/i.test(x) || isSecretName(x)) throw new Error("files with that name are not kept here (no settings, keys or passwords)");
  }
  return parts.join("/");
}

/** Everything in it that can be named, newest first. What tools leave behind (dot files, node_modules) is only not shown. */
export function roomFiles(root: string): { files: RoomFile[]; bytes: number; more: boolean } {
  const files: RoomFile[] = []; let bytes = 0, more = false;
  const walk = (dir: string, rel: string, depth: number) => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules" || e.isSymbolicLink()) continue;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (depth < 8) walk(join(dir, e.name), path, depth + 1); else more = true; continue; }
      if (!e.isFile() || isSecretName(e.name)) continue;
      if (files.length >= ROOM.files) { more = true; return; }
      try { const s = statSync(join(dir, e.name)); files.push({ path, size: s.size, at: s.mtimeMs }); bytes += s.size; } catch { /* just went */ }
    }
  };
  walk(root, "", 1);
  return { files: files.sort((a, b) => b.at - a.at), bytes, more };
}
export const roomIsFull = (root: string) => { const { files, bytes } = roomFiles(root); return files.length >= ROOM.files || bytes >= ROOM.bytes; };
function fits(root: string, adds: number) {
  const { files, bytes } = roomFiles(root);
  if (files.length >= ROOM.files || bytes + adds > ROOM.bytes) throw new Error(`the room is full (${ROOM.files} files, ${ROOM.bytes / 1024 / 1024} MB): delete what is no longer needed`);
}
function fileIn(root: string, raw: string) {
  const path = roomPath(raw), full = resolveIn(root, path, { forRead: true });
  if (!statSync(full).isFile()) throw new Error("that is a folder");
  return { path, full, size: statSync(full).size };
}
const textIn = (root: string, raw: string) => {
  const f = fileIn(root, raw);
  if (f.size > ROOM.text) throw new Error("too big to work on as text: split it into smaller files");
  const buf = readFileSync(f.full);
  if (buf.includes(0)) throw new Error("not a text file");
  return { ...f, text: buf.toString("utf8") };
};

export function roomRead(root: string, raw: string, from = 1, max = 8000): { path: string; size: number; text: string; lines: string; nextLine?: number } {
  const { path, size, text } = textIn(root, raw), all = text.split("\n");
  const out: string[] = []; let used = 0, i = Math.max(0, from - 1);
  for (; i < all.length; i++) {
    const line = all[i]!;
    if (out.length && used + line.length > max) break;
    out.push(line.slice(0, max)); used += line.length + 1;
  }
  return { path, size, text: out.join("\n"), lines: `${Math.min(from, all.length)}-${i} of ${all.length}`, ...(i < all.length ? { nextLine: i + 1 } : {}) };
}
/** Matching lines, a few per file: finding something without reading it all. */
export function roomSearch(root: string, text: string): { path: string; line: number; text: string }[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean), hits: { path: string; line: number; text: string }[] = [];
  if (!words.length) return hits;
  for (const f of roomFiles(root).files) {
    if (hits.length >= 20) break;
    if (f.size > ROOM.text || IMAGE_MIME[extname(f.path).slice(1).toLowerCase()]) continue;
    let got; try { got = textIn(root, f.path); } catch { continue; }
    let n = 0;
    for (const [i, line] of got.text.split("\n").entries()) {
      const l = line.toLowerCase();
      if (!words.every((w) => l.includes(w))) continue;
      hits.push({ path: f.path, line: i + 1, text: line.trim().slice(0, 200) });
      if (++n >= 5 || hits.length >= 20) break;
    }
  }
  return hits;
}
export function roomWrite(root: string, raw: string, text: string) {
  const path = roomPath(raw); fits(root, Buffer.byteLength(text));
  const { size } = fsx.writeFile(root, path, text); return { path, size };
}
export function roomAppend(root: string, raw: string, text: string) {
  const path = roomPath(raw), full = resolveWriteTarget(root, path);
  if (!existsSync(full)) return roomWrite(root, path, text.replace(/\n?$/, "\n"));
  const had = textIn(root, path);
  if (had.size + Buffer.byteLength(text) > ROOM.text) throw new Error("that file is full: start another one");
  fits(root, Buffer.byteLength(text));
  appendFileSync(full, (had.text && !had.text.endsWith("\n") ? "\n" : "") + text.replace(/\n?$/, "\n"));
  return { path, size: statSync(full).size };
}
export function roomEdit(root: string, raw: string, find: string, replace: string) {
  const { path, text } = textIn(root, raw), n = find ? text.split(find).length - 1 : 0;
  if (n !== 1) throw new Error(n ? `that text is there ${n} times: give more of it` : "that text is not in the file: read it first");
  return roomWrite(root, path, text.replace(find, () => replace));
}
export function roomMove(root: string, from: string, to: string) { return fsx.renamePath(root, fileIn(root, from).path, roomPath(to)); }
export function roomDelete(root: string, raw: string) { return fsx.deletePath(root, fileIn(root, raw).path); }
/** Keep a copy of something that lies elsewhere on this device (a file the person attached). */
export function roomKeep(root: string, source: string, raw: string) {
  const path = roomPath(raw), size = statSync(source).size; fits(root, size);
  const full = resolveWriteTarget(root, path);
  if (existsSync(full)) throw new Error("there is already a file with that name");
  mkdirSync(dirname(full), { recursive: true }); copyFileSync(source, full);
  return { path, size };
}
export const roomFile = (root: string, raw: string) => { const f = fileIn(root, raw); return { ...f, name: basename(f.path), mime: IMAGE_MIME[extname(f.path).slice(1).toLowerCase()] }; };

export const roomText = (root: string, raw: string) => textIn(root, raw).text;

// ---------------- for the person's own page, and for moving to another device ----------------
/** Names the person gave are not always ones the agent may use: these only have to stay inside. The path was checked by shared/rpc.ts. */
export function roomChunk(persona: string, path: string, offset: number) {
  const full = resolveIn(roomOf(persona), path, { forRead: true }), { size, mtimeMs } = statSync(full);
  if (!statSync(full).isFile()) throw new Error("not a file");
  const buf = Buffer.alloc(Math.max(0, Math.min(ROOM.chunk, size - offset))), fd = openSync(full, "r");
  try { const n = buf.length ? readSync(fd, buf, 0, buf.length, offset) : 0; return { path, size, at: mtimeMs, data: buf.subarray(0, n).toString("base64") }; } finally { closeSync(fd); }
}
/** `was`: when the person edits a file, the time of the version they had in front of them (0: a new one). */
export function roomPut(persona: string, path: string, offset: number, data: string, last: boolean, was?: number) {
  const root = roomOf(persona), full = resolveWriteTarget(root, path), part = join(root, ".moving"), buf = Buffer.from(data, "base64");
  if (was !== undefined && (existsSync(full) ? Math.abs(statSync(full).mtimeMs - was) > 1 : was > 0)) throw new Error("the file changed while you were editing it: open it again");
  if (offset === 0) { fits(root, buf.length); writeFileSync(part, buf, { mode: 0o600 }); }
  else {
    if (!existsSync(part) || statSync(part).size !== offset) throw new Error("a piece of the file is missing: try again");
    if (offset + buf.length > ROOM.bytes) throw new Error("the file is too big");
    appendFileSync(part, buf);
  }
  if (last) { fits(root, statSync(part).size); mkdirSync(dirname(full), { recursive: true }); renameSync(part, full); }
  return { ok: true };
}
export const roomRemove = (persona: string, path: string) => fsx.deletePath(roomOf(persona), path);
/** It lives on another device now, with a copy of everything: this one is set aside, not deleted, until the next time. */
export function roomLeave(persona: string) {
  if (!hasRoom(persona)) return { ok: true };
  const old = pathOf(persona) + ".moved";
  rmSync(old, { recursive: true, force: true }); renameSync(pathOf(persona), old);
  return { ok: true };
}
/** The agent was deleted. */
export function roomGone(persona: string) { for (const end of ["", ".moved"]) rmSync(pathOf(persona) + end, { recursive: true, force: true }); }
