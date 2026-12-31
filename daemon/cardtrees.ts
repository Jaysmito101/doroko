import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relPath } from "../shared/rpc.ts";
import * as lock from "./agentlock.ts";
import { writeAtomic } from "./atomicfile.ts";
import { eol, patchOf, snapshot } from "./carry.ts";
import { exec, isRepoRoot, runGit } from "./git.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { isInside, isSecretName, resolveWriteTarget } from "./policy.ts";
import { get, type Workspace } from "./workspaces.ts";

/**
 * Every card has its own copy of the project: a Git worktree in Doroko's folder that starts as the workspace is at that moment, uncommitted changes
 * included. Its workers change only that copy, so a revision holds only their work and cards run side by side. When the card is done, its approved
 * revision is merged into the workspace as uncommitted changes, and the copy is deleted. A merge that does not fit touches nothing: the copy is brought
 * up to date for the next worker, with the conflicts marked.
 */
type Meta = {
  ws: string; at: number;
  /** The last real commit, the commit the copy stands on (its own when there were uncommitted changes), and the files it started with. */
  head: string; base: string; tree: string;
  /** Its files after the last worker. */ last?: string;
  /** It did not fit the workspace in these files. */ clash?: string[];
  /** Its work is in the workspace: only the folder may be left. */ over?: true;
};
export type Copy = { path: string; head: string; tree: string; /** Files with conflicts to resolve. */ clash?: string[] };
/** Its folder is deep, and packages make it deeper than Windows takes by default. */
const LONG = ["-c", "core.longpaths=true"];
const SLOW = 180_000, IDLE = 30 * 24 * 3600_000, OID = /^[0-9a-f]{40,64}$/;
const home = () => join(configDir(), "card-worktrees");
export const lockOf = (key: string) => "tree:" + key;
function placeOf(ws: string, key: string) {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(ws) || !/^[0-9a-f]{16}$/.test(key)) throw new Error("invalid copy");
  return join(home(), ws, key);
}
const read = (ws: string, key: string): Meta | undefined => { try { return JSON.parse(readFileSync(placeOf(ws, key) + ".json", "utf8")) as Meta; } catch { return undefined; } };
const write = (ws: string, key: string, m: Meta) => { mkdirSync(join(home(), ws), { recursive: true, mode: 0o700 }); writeAtomic(placeOf(ws, key) + ".json", JSON.stringify(m)); };

/** Git keeps one list of worktrees per repository: one change at a time. */
const turns = new Map<string, Promise<unknown>>();
function inTurn<T>(ws: string, f: () => Promise<T>): Promise<T> {
  const p = (turns.get(ws) ?? Promise.resolve()).catch(() => {}).then(f);
  turns.set(ws, p.catch(() => {}));
  return p;
}
const commit = async (root: string, tree: string, parent: string, what: string) => {
  const id = (await runGit(root, ["-c", "user.name=Doroko", "-c", "user.email=doroko@localhost", "commit-tree", tree, "-p", parent, "-m", what])).trim();
  if (!OID.test(id)) throw new Error("Git could not record the files");
  return id;
};
/** Both sides come from the same files. `tree` is the result; with conflicts it has them marked in the files. */
async function merge(root: string, base: string, ours: string, theirs: string): Promise<{ tree: string; clash: string[] }> {
  const [a, b] = [await commit(root, ours, base, "Workspace"), await commit(root, theirs, base, "Card")];
  const r = await exec(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", a, b], { allowFail: true, timeout: SLOW });
  const [tree = "", ...files] = r.text.split("\0");
  if (r.code > 1 || !OID.test(tree.trim())) throw new Error("Git could not merge the changes" + (r.err ? ": " + r.err.trim().slice(0, 160) : ""));
  const clash = [...new Set(files.filter(Boolean))].slice(0, 200);
  return { tree: tree.trim(), clash: r.code ? clash.length ? clash : ["(unknown file)"] : [] };
}
/** The files of a tree in the copy. What the tree lacks goes; ignored files (installed packages) stay. */
async function fill(path: string, base: string, tree: string) {
  const conf = [...LONG, ...await eol(path)];
  await runGit(path, [...conf, "reset", "-q", "--hard", base], { timeout: SLOW });
  await runGit(path, [...LONG, "clean", "-q", "-fd"], { timeout: SLOW });
  await runGit(path, [...conf, "restore", `--source=${tree}`, "--worktree", "--", "."], { timeout: SLOW });
}
async function add(w: Workspace, path: string, at: string) {
  await wipe(w, path);
  mkdirSync(join(home(), w.id), { recursive: true, mode: 0o700 });
  await runGit(w.path, [...LONG, ...await eol(w.path), "worktree", "add", "--detach", path, at], { timeout: SLOW });
}
/** The folder first (links in it are removed, never followed), then Git's note of it. */
async function wipe(w: Workspace | undefined, path: string) {
  if (existsSync(path)) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || !isInside(realpathSync(home()), realpathSync(path))) throw new Error("not a copy of Doroko's");
    rmSync(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    if (existsSync(path)) throw new Error("the copy is still in use");
  }
  if (w) await runGit(w.path, ["worktree", "remove", "--force", path], { allowFail: true, timeout: 30_000 });
}

/** The copy of a card, made or brought up to date. Nothing where Git cannot make one: the worker then uses the workspace itself. */
export const prepare = (w: Workspace, key: string): Promise<Copy | undefined> => inTurn(w.id, async () => {
  if (!(await isRepoRoot(w.path)) || existsSync(join(w.path, ".gitmodules"))) return;
  const path = placeOf(w.id, key), had = read(w.id, key), there = existsSync(path);
  if (had && !had.over) {
    if (had.clash) {
      const mine = there ? (await snapshot(path)).tree : had.last;
      if (mine) {
        const now = await snapshot(w.path), m = await merge(w.path, had.base, now.tree, mine), next = await started(w, now);
        if (!there) await add(w, path, next.base);
        await fill(path, next.base, m.tree);
        write(w.id, key, { ...next, last: m.tree });
        return { path: realpathSync(path), head: next.head, tree: next.tree, ...(m.clash.length ? { clash: m.clash } : {}) };
      }
    }
    if (!there) { await add(w, path, had.base); if (had.last) await fill(path, had.base, had.last); }
    write(w.id, key, { ...had, at: Date.now() });
    return { path: realpathSync(path), head: had.head, tree: had.tree };
  }
  let now: Awaited<ReturnType<typeof snapshot>>;
  try { now = await snapshot(w.path); } catch { return; } // no commit yet, or a merge is under way there
  const next = await started(w, now);
  await add(w, path, next.base);
  write(w.id, key, next);
  return { path: realpathSync(path), head: next.head, tree: next.tree };
});
async function started(w: Workspace, now: { head: string; tree: string }): Promise<Meta> {
  const clean = (await runGit(w.path, ["rev-parse", now.head + "^{tree}"])).trim() === now.tree;
  return { ws: w.id, at: Date.now(), head: now.head, tree: now.tree, base: clean ? now.head : await commit(w.path, now.tree, now.head, "The workspace as it was, with its uncommitted changes") };
}
/** How a worker left it. A ref only this copy has holds what its workers made, or Git would clear it away after some weeks. */
const REF = "refs/worktree/doroko";
export async function left(ws: string, key: string, tree: string) {
  const m = read(ws, key), path = placeOf(ws, key);
  if (!m) return;
  write(ws, key, { ...m, last: tree, at: Date.now() });
  await runGit(path, ["update-ref", REF, await commit(path, tree, await held(path, REF) ?? m.base, "Card")]);
}
const held = async (root: string, ref: string) => (await runGit(root, ["rev-parse", "-q", "--verify", ref], { allowFail: true })).trim() || undefined;
/** The same for a copy that rests: in the repository itself. */
const restRef = (key: string) => "refs/doroko/cards/" + key;

/** The card is done: the files of its approved revision go into the workspace, then the copy goes. */
export const land = (w: Workspace, key: string, tree: string): Promise<{ files: number; conflicts: string[] }> => inTurn(w.id, async () => {
  const m = read(w.id, key);
  if (!m) throw new Error("the card's copy is missing on this device");
  if (m.over) { await gone(w, key).catch(() => {}); return { files: 0, conflicts: [] }; } // it was brought in before
  const owner = "land:" + key;
  lock.claim(owner, "handover", w.id, "channel");
  let files: string[] = [];
  try {
    const now = await snapshot(w.path), r = await merge(w.path, m.base, now.tree, tree);
    if (r.clash.length) { write(w.id, key, { ...m, clash: r.clash, last: tree, at: Date.now() }); return { files: 0, conflicts: r.clash }; }
    await keep(m, placeOf(w.id, key), tree);
    const patch = await patchOf(w.path, now.tree, r.tree);
    if (patch.length) {
      files = (await runGit(w.path, ["diff", "--name-only", "--no-renames", "-z", now.tree, r.tree], { timeout: SLOW })).split("\0").filter(Boolean);
      for (const f of files) {
        const rel = relPath(f);
        if (rel !== f) throw new Error(`"${f.slice(0, 120)}" cannot be written`);
        if (!rel.split("/").some(isSecretName)) resolveWriteTarget(w.path, rel);
      }
      const dir = mkdtempSync(join(tmpdir(), "doroko-land-"));
      try { // git checks that every file is still as it was a moment ago before it writes any
        writeFileSync(join(dir, "changes.patch"), patch, { mode: 0o600 });
        await runGit(w.path, [...await eol(w.path), "apply", "--whitespace=nowarn", join(dir, "changes.patch")], { timeout: SLOW });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    write(w.id, key, { ...m, over: true, at: Date.now() });
  } finally { lock.release(owner); }
  await gone(w, key).catch(() => {}); // a program may still have it open: tidy() comes back for it
  return { files: files.length, conflicts: [] };
});
async function gone(w: Workspace | undefined, key: string, ws = w!.id) {
  await wipe(w, placeOf(ws, key));
  if (w) await runGit(w.path, ["update-ref", "-d", restRef(key)], { allowFail: true });
  rmSync(placeOf(ws, key) + ".json", { force: true });
}
/** The card is gone, or ended without a revision. Changes no worker reported are kept as a patch beside it. */
export const drop = (w: Workspace, key: string): Promise<void> => inTurn(w.id, async () => {
  const m = read(w.id, key), path = placeOf(w.id, key);
  if (!m) return;
  await keep(m, path);
  write(w.id, key, { ...m, over: true });
  await gone(w, key);
});
async function keep(m: Meta, path: string, from = m.tree) {
  if (m.over || !existsSync(path)) return;
  const { tree } = await snapshot(path);
  if (tree !== m.tree && tree !== from && (from !== m.tree || tree !== m.last)) writeFileSync(path + ".patch", await patchOf(path, from, tree), { mode: 0o600 });
}
/** Copies that could not be deleted at once, and those nobody used for a month (made again from Git if the card goes on). */
export async function tidy(logger: Logger, now = Date.now()) {
  let folders: string[] = [];
  try { folders = readdirSync(home()); } catch { return; }
  for (const ws of folders) for (const f of readdirSync(join(home(), ws)).filter((x) => /^[0-9a-f]{16}\.json$/.test(x))) {
    const key = f.slice(0, 16), m = read(ws, key), path = placeOf(ws, key);
    if (!m || !m.over && (now - m.at < IDLE || !existsSync(path)) || lock.active(lockOf(key))) continue;
    try {
      await inTurn(ws, async () => {
        let w: Workspace | undefined; try { w = get(ws); } catch { if (!m.over) return; /* the workspace was removed from Doroko, the work stays */ }
        if (m.over) { await gone(w, key, ws); logger.info(`the copy ${ws}/${key} was deleted`); return; }
        const { tree } = await snapshot(path); await left(ws, key, tree);
        const tip = await held(path, REF);
        if (!w || !tip) throw new Error("its workspace is gone");
        await runGit(w.path, ["update-ref", restRef(key), tip]);
        await wipe(w, path);
        logger.info(`the copy ${ws}/${key} was deleted`);
      });
    } catch (e) { logger.warn(`the copy ${ws}/${key} stays for now: ${(e as Error).message}`); }
  }
}
