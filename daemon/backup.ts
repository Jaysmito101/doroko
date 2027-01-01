import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync, utimesSync, writeSync } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { homedir, hostname, platform } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { Database } from "bun:sqlite";
import { FRAME, frameKey, LAST, MAGIC, nonceOf, parseHeader, partKey, PIECE, TAG, type BackupHeader, type BackupPiece } from "../shared/backup.ts";
import { DAEMON_VERSION } from "../shared/version.ts";
import { renameRetrying } from "./atomicfile.ts";
import { configDir } from "./paths.ts";

/**
 * Everything Doroko keeps on this device, in one encrypted file (shared/backup.ts), and back again. That is its private folder and the
 * homes of the agents. Left out is what Doroko downloads or writes again by itself, and the working copies of cards and tasks, which are
 * Git worktrees of the person's own repositories.
 *
 * Putting one back is only possible on the device itself (`doroko restore`).
 */
const rooms = () => join(homedir(), ".doroko-agents");
const ASIDE = "before-restore-", TEMP = "backup-tmp";

/** Who this device is. A browser's backup goes without them, and a device that is in an account keeps its own: an old list of removed browsers must not come back. */
const KEYS = new Set(["identity.json", "account.json", "config.json", "peers.json", "catchup.json", "meet.json", "editors.json"]);
/** Of the moment, of this installation, or (release-state.json) what stops an older Doroko from being installed. */
const MOMENT = new Set(["status.json", "release-state.json", "release.sig.json", "update-request.json", "update-approval.json", "launch.vbs", "desktop-indicator.ps1",
  "browser-session.json", "bridge", "tunnels-state.json", "asked.json", "leaving", "account-pair.json", "account-expect.json", "localsite.json", "setup.json", "editor.json", "editor.sock", "editor-tmp", "assist",
  "card-worktrees", "agent-worktrees", TEMP]);
/** The same for both ways: what is not backed up is not taken from a file either (least of all a program). */
function leftOut(name: string): boolean {
  const n = name.toLowerCase();
  return MOMENT.has(n) || /^doroko([.-]|$)/.test(n) || n.startsWith(ASIDE) || /\.(exe|dll|cmd|bat|vbs|ps1|lnk|tmp|sqlite-wal|sqlite-shm|sqlite-journal)$/.test(n) || /\.log(\.\d+)?$/.test(n);
}

type Entry = { path: string; size: number; at: number; x?: 1 };
type About = { doroko: "backup"; device: { id: string; name: string }; version: string; platform: string; at: number; /** With the device's own keys. */ keys: boolean };
export type Made = { files: number; bytes: number; /** What could not be read. */ left: string[] };

// ---------------- making one ----------------
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const head = (v: unknown) => { const b = Buffer.from(JSON.stringify(v)); return Buffer.concat([u32(b.length), b]); };

/** Files below `dir`. Links are not followed: what they lead to is not Doroko's. */
async function* below(dir: string, rel: string, skip: (name: string, top: boolean) => boolean, left: string[], top = true): AsyncGenerator<{ full: string; path: string }> {
  let list;
  try { list = await readdir(dir, { withFileTypes: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") left.push(rel); return; }
  for (const e of list) {
    if (skip(e.name, top)) continue;
    const full = join(dir, e.name), path = `${rel}/${e.name}`;
    if (e.isDirectory()) yield* below(full, path, skip, left, false);
    else if (e.isFile()) yield { full, path };
  }
}

async function* contents(about: About, made: Made): AsyncGenerator<Buffer> {
  yield head(about);
  const dir = configDir();
  const sources = [
    below(dir, "data", (n, top) => top ? leftOut(n) || (!about.keys && KEYS.has(n.toLowerCase())) : n.endsWith(".tmp"), made.left),
    below(rooms(), "rooms", (n) => n === "node_modules", made.left), // installed again in a moment, and by far the most files
  ];
  for (const source of sources) for await (const f of source) {
    if (f.path === "data/mesh.sqlite") { // one moment of it, also while the daemon writes
      const db = new Database(f.full);
      try { const all = db.serialize(); yield head({ path: f.path, size: all.length, at: Date.now() } satisfies Entry); yield all; made.files++; made.bytes += all.length; } finally { db.close(true); }
      continue;
    }
    let file: FileHandle;
    try { file = await open(f.full, "r"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") made.left.push(f.path); continue; }
    try {
      const st = await file.stat();
      yield head({ path: f.path, size: st.size, at: Math.round(st.mtimeMs), ...(st.mode & 0o100 && platform() !== "win32" ? { x: 1 as const } : {}) } satisfies Entry);
      for (let at = 0; at < st.size;) { // as long as it was when it was opened: a log may grow meanwhile
        const b = Buffer.allocUnsafe(Math.min(FRAME, st.size - at)), { bytesRead } = await file.read(b, 0, b.length, at);
        if (!bytesRead) throw new Error(`${f.path} changed while it was being saved. Try again.`);
        yield b.subarray(0, bytesRead);
        at += bytesRead;
      }
      made.files++; made.bytes += st.size;
    } finally { await file.close(); }
  }
  yield u32(0);
}

async function* framed(source: AsyncIterable<Buffer>): AsyncGenerator<{ plain: Buffer; last: boolean }> {
  let parts: Buffer[] = [], size = 0;
  for await (const b of source) {
    parts.push(b); size += b.length;
    if (size <= FRAME) continue;
    let all = Buffer.concat(parts);
    while (all.length > FRAME) { yield { plain: all.subarray(0, FRAME), last: false }; all = all.subarray(FRAME); }
    parts = [all]; size = all.length;
  }
  yield { plain: Buffer.concat(parts), last: true };
}

/** One part: `salt` and `part` from whoever knows the password, `key` of this part alone. `wrote` hears how much of the file is ready, and may stop it by throwing. */
export async function writePart(file: string, o: { key: string; salt: string; part: string; keys: boolean; device: { id: string; name: string } }, wrote: (size: number, made: Made) => void = () => {}): Promise<Made> {
  const made: Made = { files: 0, bytes: 0, left: [] }, at = Date.now();
  const header = Buffer.from(JSON.stringify({ v: 1, salt: o.salt, part: o.part, at } satisfies BackupHeader)), key = frameKey(o.key, header);
  const about: About = { doroko: "backup", device: o.device, version: DAEMON_VERSION, platform: platform(), at, keys: o.keys };
  const out = openSync(file, "wx", 0o600);
  let size = 0, n = 0, whole = false;
  const put = (b: Uint8Array) => { for (let i = 0; i < b.length;) i += writeSync(out, b, i, b.length - i); size += b.length; };
  try {
    put(Buffer.concat([MAGIC, u32(header.length), header]));
    const from = Readable.from(contents(about, made), { objectMode: false }), zip = createGzip();
    from.on("error", (e) => zip.destroy(e));
    for await (const f of framed(from.pipe(zip) as AsyncIterable<Buffer>)) {
      const c = createCipheriv("aes-256-gcm", key, nonceOf(n++, f.last)), body = Buffer.concat([c.update(f.plain), c.final(), c.getAuthTag()]);
      put(Buffer.concat([u32((body.length | (f.last ? LAST : 0)) >>> 0), body]));
      wrote(size, made);
    }
    whole = true;
    return made;
  } finally { closeSync(out); if (!whole) rmSync(file, { force: true }); }
}

// ---------------- for a browser ----------------
/** One at a time. The file is made first and then read piece by piece, so a slow phone does not hold up what is being saved. */
type Job = { id: string; file: string; size: number; done: boolean; made?: Made; error?: string; stopped?: boolean; seen: number; timer?: ReturnType<typeof setInterval> };
let job: Job | undefined;
const IDLE_MS = 2 * 60_000;
export function endBackup(id: string) {
  if (!job || job.id !== id) return false;
  const j = job;
  job = undefined; j.stopped = true; clearInterval(j.timer);
  if (j.done || j.error) rmSync(j.file, { force: true }); // else its writer does
  return true;
}
/** What a daemon that was stopped in the middle left behind. */
export const sweepBackups = () => rmSync(join(configDir(), TEMP), { recursive: true, force: true });
export function startBackup(o: { key: string; salt: string; part: string }, device: { id: string; name: string }): { id: string } {
  if (job && Date.now() - job.seen < IDLE_MS) throw new Error("this device is already being backed up");
  if (job) endBackup(job.id);
  const id = randomBytes(8).toString("hex"), dir = join(configDir(), TEMP), j: Job = { id, file: join(dir, id), size: 0, done: false, seen: Date.now() };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  job = j;
  j.timer = setInterval(() => { if (Date.now() - j.seen >= IDLE_MS) endBackup(id); }, 30_000);
  j.timer.unref?.();
  void writePart(j.file, { ...o, keys: false, device }, (size, made) => { if (j.stopped) throw new Error("stopped"); j.size = size; j.made = made; })
    .then((made) => { j.made = made; j.done = true; if (j.stopped) rmSync(j.file, { force: true }); }, (e) => { j.error = e instanceof Error ? e.message : String(e); });
  return { id };
}
export function readBackup(id: string, offset: number): BackupPiece {
  const j = job;
  if (!j || j.id !== id) throw new Error("that backup is no longer there: start again");
  j.seen = Date.now();
  if (j.error) { endBackup(id); throw new Error(j.error); }
  const want = Math.max(0, Math.min(PIECE, j.size - offset)), b = Buffer.alloc(want);
  if (want) { const fd = openSync(j.file, "r"); try { for (let i = 0; i < want;) { const n = readSync(fd, b, i, want - i, offset + i); if (!n) throw new Error("the backup could not be read"); i += n; } } finally { closeSync(fd); } }
  return { data: b.toString("base64"), size: j.size, done: j.done, files: j.made?.files ?? 0, left: (j.made?.left ?? []).slice(0, 20) };
}

// ---------------- opening one ----------------
export type Part = { header: BackupHeader; raw: Buffer; /** Where its frames are. */ from: number; to: number };
const DAMAGED = "This backup is damaged or incomplete.";
/** The parts of a file, without the password. */
export function partsOf(file: string): Part[] {
  const fd = openSync(file, "r"), total = statSync(file).size, out: Part[] = [];
  const at = (pos: number, n: number) => { const b = Buffer.alloc(n); if (pos + n > total || readSync(fd, b, 0, n, pos) !== n) throw new Error(out.length || pos ? DAMAGED : "That is not a Doroko backup."); return b; };
  try {
    for (let pos = 0; pos < total;) {
      if (!at(pos, MAGIC.length).equals(MAGIC)) throw new Error(pos ? DAMAGED : "That is not a Doroko backup.");
      pos += MAGIC.length;
      const n = at(pos, 4).readUInt32BE(); pos += 4;
      if (n > 1024) throw new Error(DAMAGED);
      const raw = at(pos, n), header = parseHeader(raw.toString()); pos += n;
      if (!header) throw new Error("This backup was made by a newer Doroko, or it is damaged.");
      const from = pos;
      for (let last = false; !last;) {
        const len = at(pos, 4).readUInt32BE(), size = len & ~LAST; last = len >= LAST;
        if (size < TAG || size > FRAME + TAG || pos + 4 + size > total) throw new Error(DAMAGED);
        pos += 4 + size;
      }
      out.push({ header, raw, from, to: pos });
    }
    if (!out.length) throw new Error("That is not a Doroko backup.");
    return out;
  } finally { closeSync(fd); }
}

async function* opened(file: string, part: Part, key: Uint8Array): AsyncGenerator<Buffer> {
  const f = await open(file, "r");
  try {
    let n = 0, ended = false;
    for (let pos = part.from; pos < part.to;) {
      const l = Buffer.alloc(4); await f.read(l, 0, 4, pos);
      const len = l.readUInt32BE(), b = Buffer.alloc(len & ~LAST), last = len >= LAST, { bytesRead } = await f.read(b, 0, b.length, pos + 4);
      if (bytesRead !== b.length || b.length < TAG) throw new Error(DAMAGED);
      const d = createDecipheriv("aes-256-gcm", key, nonceOf(n, last), { authTagLength: TAG });
      d.setAuthTag(b.subarray(b.length - TAG));
      let plain: Buffer;
      try { plain = Buffer.concat([d.update(b.subarray(0, b.length - TAG)), d.final()]); }
      catch { throw new Error(n ? DAMAGED : "Wrong password (or the file is damaged)."); }
      n++; ended = last; pos += 4 + b.length;
      yield plain;
    }
    if (!ended) throw new Error(DAMAGED);
  } finally { await f.close(); }
}

/** Reads exactly as much as is asked for. */
class Reader {
  private it: AsyncIterator<Buffer>; private had: Buffer = Buffer.alloc(0);
  constructor(from: AsyncIterable<Buffer>) { this.it = from[Symbol.asyncIterator](); }
  async some(max: number): Promise<Buffer> {
    while (!this.had.length) { const r = await this.it.next(); if (r.done) throw new Error(DAMAGED); this.had = r.value; }
    const b = this.had.subarray(0, max); this.had = this.had.subarray(b.length); return b;
  }
  async exactly(n: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (let left = n; left > 0;) { const b = await this.some(left); parts.push(b); left -= b.length; }
    return Buffer.concat(parts);
  }
  async json<T>(): Promise<T | null> {
    const n = (await this.exactly(4)).readUInt32BE();
    if (n > 64 * 1024) throw new Error(DAMAGED);
    return n ? JSON.parse((await this.exactly(n)).toString()) as T : null;
  }
  /** To the very end, so that every frame was checked. */
  async end() { if (this.had.length || !(await this.it.next()).done) throw new Error(DAMAGED); }
  async stop() { await this.it.return?.(); }
}
function reading(file: string, part: Part, key: Uint8Array): Reader {
  const from = Readable.from(opened(file, part, frameKey(partKey(key, part.header.part), part.raw)), { objectMode: false }), zip = createGunzip();
  from.on("error", (e) => zip.destroy(e));
  return new Reader(from.pipe(zip) as AsyncIterable<Buffer>);
}
async function aboutOf(r: Reader): Promise<About> {
  const a = await r.json<About>();
  if (a?.doroko !== "backup" || typeof a.device?.id !== "string" || typeof a.device.name !== "string") throw new Error(DAMAGED);
  return a;
}
/** Which device a part is of, and when it was made. `key`: shared/backup.ts passwordKey. */
export async function lookAt(file: string, part: Part, key: Uint8Array): Promise<About> {
  const r = reading(file, part, key);
  try { return await aboutOf(r); } finally { await r.stop(); }
}

/** Where a file of a backup goes below the two folders, or null for one that must not be written. */
export function placeOf(path: string): { root: "data" | "rooms"; parts: string[] } | null {
  const [root, ...parts] = path.split("/");
  if ((root !== "data" && root !== "rooms") || !parts.length || parts.length > 64 || path.length > 2000) return null;
  // also what Windows would read differently: streams (a:b), devices, and names it shortens to another
  for (const p of parts) if (!p || p === "." || p === ".." || /[\x00-\x1f\\]/.test(p) || (platform() === "win32" && (/[<>:"|?*]|[. ]$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)))) return null;
  if (root === "data" && (leftOut(parts[0]!) || /~\d/.test(parts[0]!))) return null;
  if (root === "rooms" && !/^[0-9a-f]{16}$/.test(parts[0]!)) return null;
  return { root, parts };
}

export type Restored = { files: number; /** Names this system cannot have. */ left: string[]; /** Where the data from before is. */ aside: string[]; /** The shared settings of the backup, still to be merged (`keep`). */ settings?: string };
/**
 * Puts one part back. All of it is unpacked and checked beside the real folders first; only then are they exchanged, and if that fails
 * everything goes back to where it was. `keep`: this device stays who it is, with its own keys and its own record of who connected.
 * The daemon must not run (`ready` stops it, when there is nothing left that could fail before).
 */
export async function restorePart(file: string, part: Part, key: Uint8Array, keep: boolean, ready: () => Promise<void>): Promise<Restored> {
  const dir = configDir(), id = randomBytes(4).toString("hex"), stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-") + "-" + id;
  const stage = { data: join(dir, `${ASIDE}new-${id}`), rooms: `${rooms()}.new-${id}` }, old = { data: join(dir, ASIDE + stamp), rooms: `${rooms()}.${ASIDE}${stamp}` };
  const out: Restored = { files: 0, left: [], aside: [] };
  mkdirSync(stage.data, { recursive: true, mode: 0o700 }); mkdirSync(stage.rooms, { recursive: true, mode: 0o700 });
  try {
    const r = reading(file, part, key);
    try {
      await aboutOf(r);
      for (let e = await r.json<Entry>(); e; e = await r.json<Entry>()) {
        if (typeof e.path !== "string" || !Number.isSafeInteger(e.size) || e.size < 0) throw new Error(DAMAGED);
        const to = placeOf(e.path), fd = to && (() => { const f = join(stage[to.root], ...to.parts); mkdirSync(dirname(f), { recursive: true, mode: 0o700 }); return { f, n: openSync(f, "wx", e.x ? 0o700 : 0o600) }; })();
        try { for (let left = e.size; left > 0;) { const b = await r.some(Math.min(left, FRAME)); if (fd) for (let i = 0; i < b.length;) i += writeSync(fd.n, b, i, b.length - i); left -= b.length; } }
        finally { if (fd) closeSync(fd.n); }
        if (!fd) { out.left.push(e.path); continue; }
        if (Number.isSafeInteger(e.at) && e.at > 0) utimesSync(fd.f, e.at / 1000, e.at / 1000);
        out.files++;
      }
      await r.end();
    } finally { await r.stop(); }
    await ready();
    const moved: [string, string][] = [], move = (from: string, to: string) => { if (existsSync(to)) throw new Error(`${to} is in the way`); renameRetrying(from, to); moved.push([from, to]); };
    try {
      const has = new Set(readdirSync(dir).map((n) => n.toLowerCase())), came = readdirSync(stage.data);
      const stays = (n: string) => keep && (KEYS.has(n.toLowerCase()) || (["activity.jsonl", "mesh.sqlite"].includes(n.toLowerCase()) && has.has(n.toLowerCase())));
      mkdirSync(old.data, { mode: 0o700 });
      for (const n of readdirSync(dir)) if (!leftOut(n) && !stays(n)) move(join(dir, n), join(old.data, n));
      for (const n of came) if (!stays(n)) move(join(stage.data, n), join(dir, n)); else if (n === "mesh.sqlite") out.settings = join(stage.data, n);
      if (existsSync(rooms())) move(rooms(), old.rooms);
      move(stage.rooms, rooms());
    } catch (e) {
      delete out.settings;
      for (const [from, to] of moved.reverse()) renameRetrying(to, from);
      if (existsSync(old.data) && !readdirSync(old.data).length) rmSync(old.data, { recursive: true });
      throw new Error(`Nothing was changed: ${e instanceof Error ? e.message : e}`);
    }
    if (readdirSync(old.data).length) out.aside.push(old.data); else rmSync(old.data, { recursive: true });
    if (existsSync(old.rooms)) out.aside.push(old.rooms);
    return out;
  } finally {
    if (!out.settings) rmSync(stage.data, { recursive: true, force: true }); // else whoever merges them
    rmSync(stage.rooms, { recursive: true, force: true });
  }
}
/** For the caller's sake: which device this is called. */
export const plainName = () => hostname().slice(0, 64) || "device";
