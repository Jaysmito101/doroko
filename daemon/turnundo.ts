import { existsSync, rmSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Turn } from "../shared/agentchat.ts";
import { relPath } from "../shared/rpc.ts";
import { auditRepo, exec, isRepoRoot, runGit } from "./git.ts";
import { resolveWriteTarget } from "./policy.ts";

/**
 * Undo for one agent reply. As a reply starts, the workspace is recorded as a commit object (`git stash create`: it changes nothing, not even
 * the stash list or the index); undoing puts back, from that record, only the files that reply's edits touched. Files the record does not
 * have are removed only when the reply itself created them; anything else it cannot know the earlier state of is left alone and reported.
 */
const OID = /^[0-9a-f]{40,64}$/;

export async function snapshot(root: string): Promise<string | undefined> {
  try {
    if (!(await isRepoRoot(root))) return;
    await auditRepo(root);
    const c = (await runGit(root, ["stash", "create"], { allowFail: true, timeout: 20_000 })).trim();
    if (OID.test(c)) return c;
    const h = (await runGit(root, ["rev-parse", "--verify", "-q", "HEAD"], { allowFail: true })).trim(); // nothing to record beyond the last commit
    return OID.test(h) ? h : undefined;
  } catch { return; }
}

const EDIT = /edit|write|patch|replace|file_change|create_file|delete_file|notebook/i;
const CREATE = /^(write|create_file)$/i;
const field = (o: Record<string, unknown>) => [o.file_path, o.filePath, o.path, o.target_file, o.notebook_path].find((v): v is string => typeof v === "string" && !!v);

/** The files a reply's successful edits touched, relative to the workspace, and which of them it created. Paths outside it are ignored. */
export function touched(turn: Turn, root: string): { files: string[]; created: Set<string> } {
  const files = new Set<string>(), created = new Set<string>();
  const rel = (p: string) => {
    const r = relative(resolve(root), isAbsolute(p) ? p : resolve(root, p)).replace(/\\/g, "/");
    return r && !r.startsWith("..") && !isAbsolute(r) ? relPath(r) : null;
  };
  for (const b of turn.blocks) {
    if (b.k !== "tool" || b.status !== "ok" || !EDIT.test(b.name) || /^mcp__/i.test(b.name)) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(b.input); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    const one = field(o);
    const list: { p: string; made: boolean }[] = one ? [{ p: one, made: CREATE.test(b.name) }]
      : Array.isArray(o.changes) ? o.changes.flatMap((c) => (c && typeof c === "object" && typeof (c as any).path === "string" ? [{ p: (c as any).path as string, made: (c as any).kind === "add" }] : [])) : [];
    for (const { p, made } of list) { const r = rel(p); if (r) { files.add(r); if (made) created.add(r); } }
  }
  return { files: [...files], created };
}

export async function restore(root: string, snap: string, files: string[], created: Set<string>): Promise<{ restored: string[]; removed: string[]; skipped: string[] }> {
  if (!OID.test(snap)) throw new Error("this reply has no snapshot to go back to");
  await auditRepo(root);
  const restored: string[] = [], removed: string[] = [], skipped: string[] = [];
  for (const rel of files.slice(0, 500)) {
    let target: string;
    try { target = resolveWriteTarget(root, rel); } catch { skipped.push(rel); continue; } // outside the workspace, or a protected file
    const has = (await exec(root, ["cat-file", "-e", `${snap}:${rel}`], { allowFail: true })).code === 0;
    if (has) { await runGit(root, ["restore", `--source=${snap}`, "--worktree", "--", `:(literal)${rel}`]); restored.push(rel); }
    else if (created.has(rel)) { if (existsSync(target)) rmSync(target, { force: true }); removed.push(rel); }
    else skipped.push(rel);
  }
  return { restored, removed, skipped };
}
