import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relPath } from "../shared/rpc.ts";
import { auditRepo, exec, isRepoRoot, runGit } from "./git.ts";
import { DIFF_EXCLUDES, isSecretName, resolveWriteTarget } from "./policy.ts";

/**
 * The whole working tree of a workspace as a git tree object: every tracked and untracked file that is not ignored, exactly as it is on disk
 * now (staged or not). Built in a temporary index, so the repository's own index, stash, refs and files are not touched; the only trace is
 * the objects it writes (unreferenced, so git's garbage collection removes them after its usual grace period of about two weeks).
 * Used for checkpoints (record now, put back later) and reviews (what changed since a point).
 */
const OID = /^[0-9a-f]{40,64}$/;
const SLOW = 120_000;

export async function ensureRepo(root: string) {
  if (!(await isRepoRoot(root))) throw new Error("this workspace is not a git repository (checkpoints and reviews need git)");
  await auditRepo(root);
}

/** The working tree now, as a tree id. Secret files (.env, keys) are left out: they are never copied into git objects. */
export async function treeNow(root: string, o: { /** Git settings for reading the files. */ conf?: string[]; /** Pathspecs of what to leave out instead of the usual ones. */ leaveOut?: string[] } = {}): Promise<string> {
  await ensureRepo(root);
  const dir = mkdtempSync(join(tmpdir(), "doroko-tree-"));
  const index = join(dir, "index");
  try {
    const head = (await runGit(root, ["rev-parse", "--verify", "-q", "HEAD^{tree}"], { allowFail: true })).trim();
    if (OID.test(head)) await runGit(root, ["read-tree", head], { indexFile: index, timeout: SLOW });
    await runGit(root, [...o.conf ?? [], "add", "-A", "--", ".", ...o.leaveOut ?? DIFF_EXCLUDES], { indexFile: index, timeout: SLOW });
    const tree = (await runGit(root, ["write-tree"], { indexFile: index, timeout: SLOW })).trim();
    if (!OID.test(tree)) throw new Error("could not record the workspace");
    return tree;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** HEAD's tree, or the empty tree in a repository without commits. */
export async function headTree(root: string): Promise<string> {
  const head = (await runGit(root, ["rev-parse", "--verify", "-q", "HEAD^{tree}"], { allowFail: true })).trim();
  if (OID.test(head)) return head;
  return (await runGit(root, ["hash-object", "-t", "tree", "--stdin"], { allowFail: true })).trim() || "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
}

/** A tree id this repository has, or an error. */
export async function checkTree(root: string, tree: string) {
  if (!OID.test(tree)) throw new Error("not a valid checkpoint");
  const t = (await exec(root, ["cat-file", "-t", tree], { allowFail: true })).text.trim();
  if (t !== "tree") throw new Error("that checkpoint is no longer in the repository (git may have cleaned it up)");
}

/** A unified diff between two trees (secret files left out), and the files in it. */
export async function diffTrees(root: string, from: string, to: string, paths: string[] = []): Promise<{ diff: string; truncated: boolean; files: string[] }> {
  const spec = paths.length ? ["--", ...paths.map((p) => `:(literal)${p}`), ...DIFF_EXCLUDES] : ["--", ".", ...DIFF_EXCLUDES];
  const r = await exec(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--find-renames", from, to, ...spec], { timeout: SLOW });
  const files = (await runGit(root, ["diff", "--name-only", "-z", "--find-renames", from, to, ...spec], { timeout: SLOW })).split("\0").filter(Boolean);
  return { diff: r.text, truncated: r.truncated, files };
}

/** Files that differ between two trees: [status, path] with status A (only in `to`), D (only in `from`) or M. */
async function changes(root: string, from: string, to: string): Promise<[string, string][]> {
  const out = await runGit(root, ["diff", "--name-status", "--no-renames", "-z", from, to, "--", ".", ...DIFF_EXCLUDES], { timeout: SLOW });
  const parts = out.split("\0");
  const list: [string, string][] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i] && parts[i + 1]) list.push([parts[i]![0]!, parts[i + 1]!]);
  return list;
}

/**
 * Put the workspace back to how it was at `tree`: files changed since are restored, files deleted since come back, files created since are
 * removed. Ignored files (build output, node_modules) and secret files are left alone; so are paths the workspace rules protect.
 */
export async function restoreTree(root: string, tree: string): Promise<{ restored: string[]; removed: string[]; skipped: string[] }> {
  await ensureRepo(root);
  await checkTree(root, tree);
  const now = await treeNow(root);
  const restored: string[] = [], removed: string[] = [], skipped: string[] = [];
  const list = await changes(root, tree, now);
  if (list.length > 5000) throw new Error(`${list.length} files changed since that checkpoint; that is too many to put back safely`);
  const back: string[] = [];
  for (const [st, raw] of list) {
    const rel = relPath(raw);
    if (!rel || rel.split("/").some(isSecretName)) { skipped.push(raw); continue; }
    let target: string;
    try { target = resolveWriteTarget(root, rel); } catch { skipped.push(rel); continue; }
    if (st === "A") { if (existsSync(target)) rmSync(target, { force: true }); removed.push(rel); }
    else back.push(rel);
  }
  for (let i = 0; i < back.length; i += 100) { // in batches: one git call per 100 files
    const batch = back.slice(i, i + 100);
    await runGit(root, ["restore", `--source=${tree}`, "--worktree", "--", ...batch.map((p) => `:(literal)${p}`)], { timeout: SLOW });
    restored.push(...batch);
  }
  return { restored, removed, skipped };
}

/** How many files a tree has that differ from HEAD (for showing a checkpoint). */
export async function changedSinceHead(root: string, tree: string): Promise<number> {
  return (await changes(root, await headTree(root), tree)).length;
}
