import { readFileSync, statSync, writeFileSync } from "node:fs";
import { applyChoices, parseConflicts, type Choice } from "./conflicts.ts";
import { exec, operation, repo, runGit } from "./git.ts";
import { resolveIn } from "./policy.ts";

/**
 * The rest of the git suite: merge strategies, history editing, conflict resolution, stashes, tags, commit details.
 * Same rules as git.ts: fixed argv (never a shell), hooks off, names validated upstream (shared/rpc.ts), and no operation that can
 * silently destroy work (no reset --hard, no force push, no branch -D).
 */
const short = (t: string, n = 500) => t.trim().slice(0, n);

export type OpResult = { output: string; conflicts: boolean };

/** Runs a command that may stop on conflicts. Conflicts are a normal outcome (reported), anything else is an error. */
async function withConflicts(root: string, args: string[], opts: { network?: boolean; timeout?: number } = {}): Promise<OpResult> {
  const r = await exec(root, args, { allowFail: true, ...opts });
  if (r.code === 0) return { output: short(r.text || r.err), conflicts: false };
  const unmerged = (await runGit(root, ["ls-files", "-u"], { allowFail: true })).trim().length > 0;
  if (unmerged || operation(root)) return { output: short(r.text + r.err), conflicts: true };
  throw new Error(short(r.err || r.text || `git exited with ${r.code}`, 400));
}

export async function merge(root: string, name: string, mode: "ff-only" | "merge") {
  await repo(root);
  return withConflicts(root, mode === "merge" ? ["merge", "--no-edit", name] : ["merge", "--ff-only", name], { timeout: 60_000 });
}

export async function pull(root: string, mode: "ff-only" | "merge") {
  await repo(root);
  return withConflicts(root, mode === "merge" ? ["pull", "--no-rebase", "--no-edit"] : ["pull", "--ff-only"], { network: true, timeout: 90_000 });
}

/** Undo the last commit but keep its changes staged (`git reset --soft HEAD~1`). Never touches the working tree. */
export async function undoCommit(root: string) {
  await repo(root);
  if (!(await runGit(root, ["rev-parse", "--verify", "-q", "HEAD~1"], { allowFail: true })).trim()) throw new Error("there is no earlier commit to go back to");
  await runGit(root, ["reset", "--soft", "HEAD~1"]);
  return {};
}

async function parents(root: string, commit: string): Promise<number> {
  const out = (await runGit(root, ["rev-list", "--parents", "-n", "1", commit])).trim();
  return out ? out.split(" ").length - 1 : 0;
}

export async function revert(root: string, commit: string) {
  await repo(root);
  if ((await parents(root, commit)) > 1) throw new Error("reverting a merge commit is not supported here (it needs a choice of parent); do it on the device");
  return withConflicts(root, ["revert", "--no-edit", commit]);
}

export async function cherryPick(root: string, commit: string) {
  await repo(root);
  if ((await parents(root, commit)) > 1) throw new Error("cherry-picking a merge commit is not supported here; do it on the device");
  return withConflicts(root, ["cherry-pick", commit]);
}

/** Abort whatever multi-step operation is in progress (merge, revert, cherry-pick, rebase), restoring the state before it started. */
export async function opAbort(root: string) {
  await repo(root);
  const op = operation(root);
  if (!op) throw new Error("nothing is in progress");
  await runGit(root, [op, "--abort"]);
  return { op };
}

/** Finish the operation once every conflict is resolved and staged. A merge is completed with a merge commit. */
export async function opContinue(root: string, message?: string) {
  await repo(root);
  const op = operation(root);
  if (!op) throw new Error("nothing is in progress");
  if (op === "merge") await runGit(root, ["commit", "--no-verify", ...(message ? ["-m", message] : ["--no-edit"])], { timeout: 60_000 });
  else await runGit(root, [op, "--continue"], { timeout: 60_000 });
  return { op };
}

// ---------------- stashes ----------------
export async function stash(root: string, a: { action: "push" | "pop" | "count" | "list" | "apply" | "drop"; message?: string; index?: number }) {
  await repo(root);
  const ref = `stash@{${a.index ?? 0}}`;
  if (a.action === "count" || a.action === "list") {
    const out = await runGit(root, ["stash", "list", "--format=%gd%x1f%at%x1f%gs%x1e"], { allowFail: true });
    const items = out.split("\x1e").map((r) => r.trim()).filter(Boolean).map((r) => {
      const [gd, at, msg] = r.split("\x1f");
      return { index: Number(/\{(\d+)\}/.exec(gd ?? "")?.[1] ?? 0), at: Number(at) * 1000, message: msg ?? "" };
    });
    return a.action === "count" ? { count: items.length } : { stashes: items };
  }
  if (a.action === "push") return { output: short(await runGit(root, ["stash", "push", "-m", a.message || "doroko stash"]), 300) };
  if (a.action === "drop") return { output: short(await runGit(root, ["stash", "drop", ref]), 300) };
  return withConflicts(root, ["stash", a.action === "pop" ? "pop" : "apply", ...(a.action === "apply" ? [ref] : [])]);
}

// ---------------- tags ----------------
export async function tagList(root: string) {
  await repo(root);
  const out = await runGit(root, ["for-each-ref", "refs/tags", "--sort=-creatordate", "--count=300", "--format=%(refname:short)%1f%(objectname:short)%1f%(creatordate:unix)%1f%(subject)%1f%(objecttype)%1e"], { allowFail: true });
  return out.split("\x1e").map((r) => r.trim()).filter(Boolean).map((r) => {
    const [name, hash, at, subject, type] = r.split("\x1f");
    return { name: name!, hash: hash!, at: Number(at) * 1000, subject: subject ?? "", annotated: type === "tag" };
  });
}
export async function tagCreate(root: string, name: string, commit?: string, message?: string) {
  await repo(root);
  await runGit(root, ["tag", ...(message ? ["-a", "-m", message] : []), name, ...(commit ? [commit] : [])]);
  return {};
}
export async function tagDelete(root: string, name: string) { await repo(root); await runGit(root, ["tag", "-d", name]); return {}; }

// ---------------- commit details ----------------
export async function show(root: string, hash: string) {
  await repo(root);
  const out = await runGit(root, ["show", "-s", "--format=%H%x1f%an%x1f%at%x1f%P%x1f%D%x1f%B", hash]);
  const [h, author, at, ps, refs, ...body] = out.split("\x1f");
  return { hash: h!.trim(), author: author ?? "", at: Number(at) * 1000, parents: (ps ?? "").trim().split(" ").filter(Boolean), refs: refs ?? "", message: body.join("\x1f").trim().slice(0, 4000) };
}

// ---------------- conflict resolution ----------------
const MAX_CONFLICT_FILE = 1024 * 1024;

async function assertUnmerged(root: string, path: string) {
  if (!(await runGit(root, ["ls-files", "-u", "--", path], { allowFail: true })).trim()) throw new Error("that file is not in conflict");
}
function readText(root: string, path: string): { file: string; text: string } {
  const file = resolveIn(root, path, { forRead: true });
  const st = statSync(file);
  if (!st.isFile()) throw new Error("not a file");
  if (st.size > MAX_CONFLICT_FILE) throw new Error("file is too large to resolve here; resolve it on the device");
  const buf = readFileSync(file);
  if (buf.includes(0)) throw new Error("binary file: choose ours or theirs for the whole file");
  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) throw new Error("file is not valid UTF-8: choose ours or theirs for the whole file");
  return { file, text };
}

/** The conflicted file as plain and conflict segments, for the resolver UI. */
export async function conflicts(root: string, path: string) {
  await repo(root);
  await assertUnmerged(root, path);
  const { text } = readText(root, path);
  const r = parseConflicts(text);
  return { path, segments: r.segs, count: r.count, malformed: r.malformed };
}

/** Resolve one file: the whole file from one side, or block by block. The caller can only pick sides; file content is never accepted. */
export async function resolve(root: string, path: string, a: { mode?: "ours" | "theirs"; choices?: Choice[] }) {
  await repo(root);
  await assertUnmerged(root, path);
  if (a.mode) {
    const r = await exec(root, ["checkout", `--${a.mode}`, "--", path], { allowFail: true });
    if (r.code !== 0) await runGit(root, ["rm", "--", path]); // that side deleted the file: accept the deletion
    else await runGit(root, ["add", "--", path]);
    return {};
  }
  const { file, text } = readText(root, path);
  const parsed = parseConflicts(text);
  if (parsed.malformed || parsed.count === 0) throw new Error("the conflict markers in this file cannot be parsed: choose ours or theirs for the whole file");
  const out = applyChoices(parsed.segs, a.choices ?? []);
  writeFileSync(file, out);
  await runGit(root, ["add", "--", path]);
  return {};
}

