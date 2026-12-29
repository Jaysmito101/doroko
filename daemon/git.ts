import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BLOB_REV, refName, relPath } from "../shared/rpc.ts";
import { IMAGE_MIME } from "./fs.ts";
import { DIFF_EXCLUDES, inDeny, isInside, isSecretName, resolveIn } from "./policy.ts";

const MAX_OUT = 2 * 1024 * 1024;

/** Repo-local config keys that can make git execute programs or reach outside the repo. */
const DANGEROUS =
  /^(core\.(fsmonitor|sshcommand|pager|editor|hookspath|askpass|gitproxy|worktree)|credential\..*|diff\.external|diff\..+\.(command|textconv)|filter\..+\.(clean|smudge|process)|merge\..+\.driver|include\.path|includeif\..+|url\..+\.(insteadof|pushinsteadof)|http\.(proxy|.*sslcert.*)|gpg\..*program|remote\..+\.(uploadpack|receivepack|proxy|vcs)|sequence\.editor|submodule\..+\.update)$/i;

function env(network: boolean): Record<string, string> {
  const keep = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA",
    "USER", "USERNAME", "LANG", "HOMEDRIVE", "HOMEPATH", "SSH_AUTH_SOCK", "ProgramData", "ProgramFiles", "COMSPEC", "PATHEXT"];
  const e: Record<string, string> = {};
  for (const k of keep) { const v = process.env[k]; if (v !== undefined) e[k] = v; }
  e.GIT_TERMINAL_PROMPT = "0";
  e.GIT_OPTIONAL_LOCKS = "0";
  e.GCM_INTERACTIVE = "never";
  e.GIT_EDITOR = "true";
  e.LC_ALL = "C.UTF-8";
  if (network) e.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  return e;
}

const BASE = [
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.quotepath=off",
  "-c", "core.autocrlf=false",
  "-c", "protocol.ext.allow=never",
  "-c", "protocol.file.allow=never",
  "-c", "diff.external=",
];

/** indexFile: an absolute path to a private index to use instead of the repository's own (GIT_INDEX_FILE), so the user's staging area is never touched. */
export type Opts = { timeout?: number; network?: boolean; noRepo?: boolean; allowFail?: boolean; indexFile?: string; /** Keep up to this many bytes of output (2 MB if not given). */ maxOut?: number };
export const runGit = (cwd: string, args: string[], opts: Opts = {}) => exec(cwd, args, opts).then((r) => r.text);
/** End a process and everything it started (Windows does not end children with their parent). Never blocks the daemon. */
function killTree(pid: number) {
  try {
    if (platform() === "win32") Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    else process.kill(pid, "SIGKILL");
  } catch { /* already gone */ }
}
export async function exec(cwd: string, args: string[], opts: Opts): Promise<{ text: string; buf: Buffer; truncated: boolean; code: number; err: string }> {
  const e = env(!!opts.network);
  if (opts.indexFile) e.GIT_INDEX_FILE = opts.indexFile;
  const proc = Bun.spawn(["git", ...BASE, ...args], {
    cwd, env: e, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true,
  });
  // Past the limit: end git AND the git processes it started (status runs one per submodule; on Windows killing the parent leaves them,
  // and they keep its output open), then stop waiting for that output: a request must never hang on a git that will not end.
  let timedOut = false, giveUp = () => {};
  const gaveUp = new Promise<"gave up">((r) => { giveUp = () => r("gave up"); });
  const limit = opts.timeout ?? 30_000;
  const timer = setTimeout(() => { timedOut = true; killTree(proc.pid); setTimeout(giveUp, 2_000); }, limit);
  const maxOut = opts.maxOut ?? MAX_OUT;
  const read = async (s: ReadableStream<Uint8Array>) => {
    const chunks: Uint8Array[] = []; let n = 0;
    for await (const c of s) { n += c.length; if (n <= maxOut) chunks.push(c); }
    const buf = Buffer.concat(chunks);
    return { text: buf.toString("utf8"), buf, truncated: n > maxOut };
  };
  const done = await Promise.race([Promise.all([read(proc.stdout), read(proc.stderr), proc.exited]), gaveUp]);
  clearTimeout(timer);
  if (done === "gave up" || timedOut) throw new Error(`git ${args[0] ?? ""} took longer than ${Math.round(limit / 1000)} s and was stopped (a very large working tree or many submodules?)`);
  const [out, err, code] = done;
  if (code !== 0 && !opts.allowFail) throw new Error((err.text.trim() || out.text.trim() || `git exited with ${code}`).slice(0, 400));
  return { ...out, code, err: err.text };
}


export async function isRepoRoot(root: string): Promise<boolean> {
  try {
    const top = (await runGit(root, ["rev-parse", "--show-toplevel"])).trim();
    return norm(top.replace(/\//g, "\\")) === norm(root.replace(/\//g, "\\")) || norm(top) === norm(root);
  } catch { return false; }
}
const norm = (s: string) => (platform() === "win32" || platform() === "darwin" ? s.toLowerCase() : s);

export async function auditRepo(root: string) {
  const out = await runGit(root, ["config", "--local", "--list", "--name-only"], { allowFail: true });
  const bad = out.split("\n").map((l) => l.trim()).filter((k) => k && DANGEROUS.test(k));
  if (bad.length) throw new Error(`repo config has unsafe settings (${[...new Set(bad)].slice(0, 3).join(", ")}); remove them locally to use this repo`);
}

export async function repo(root: string) {
  if (!(await isRepoRoot(root))) throw new Error("not a git repository");
  await auditRepo(root);
}

export type Op = "merge" | "revert" | "cherry-pick" | "rebase";
/** The multi-step operation in progress (a merge stopped on conflicts, ...), found from git's own state files. No process is spawned. */
export function operation(root: string): Op | null {
  let gd = join(root, ".git");
  try {
    if (statSync(gd).isFile()) { const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gd, "utf8")); if (!m) return null; gd = resolve(root, m[1]!.trim()); } // worktrees, submodules
  } catch { return null; }
  if (existsSync(join(gd, "MERGE_HEAD"))) return "merge";
  if (existsSync(join(gd, "REVERT_HEAD"))) return "revert";
  if (existsSync(join(gd, "CHERRY_PICK_HEAD"))) return "cherry-pick";
  if (existsSync(join(gd, "rebase-merge")) || existsSync(join(gd, "rebase-apply"))) return "rebase";
  return null;
}

/**
 * Several views ask for the same workspace's status at once (the workspace page, a conversation, its branch chip): they share one git run,
 * and an answer a moment old is reused. On a big repository each run can take seconds; without this they pile up and use every request slot.
 */
const statusRuns = new Map<string, { at: number; p: Promise<Awaited<ReturnType<typeof statusNow>>> }>();
const STATUS_REUSE_MS = 1_500;
/** Something changed the workspace (a commit, a checkout, a file write): the next status runs fresh. */
export function forgetStatus(root?: string) { if (root) statusRuns.delete(root); else statusRuns.clear(); }
export function status(root: string) {
  const hit = statusRuns.get(root);
  if (hit && (hit.at === 0 || Date.now() - hit.at < STATUS_REUSE_MS)) return hit.p;
  const run = { at: 0, p: statusNow(root) };
  statusRuns.set(root, run);
  run.p.then(() => { run.at = Date.now(); }, () => { if (statusRuns.get(root) === run) statusRuns.delete(root); });
  return run.p;
}
async function statusNow(root: string) {
  await repo(root);
  const out = await runGit(root, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"]);
  const parts = out.split("\0");
  let branch = "", oid = "", upstream = "", ahead = 0, behind = 0;
  const entries: { path: string; index: string; worktree: string; orig?: string; untracked?: boolean; conflict?: boolean }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const l = parts[i]!;
    if (!l) continue;
    if (l.startsWith("# branch.head ")) branch = l.slice(14);
    else if (l.startsWith("# branch.oid ")) oid = l.slice(13);
    else if (l.startsWith("# branch.upstream ")) upstream = l.slice(18);
    else if (l.startsWith("# branch.ab ")) { const m = /\+(\d+) -(\d+)/.exec(l); if (m) { ahead = +m[1]!; behind = +m[2]!; } }
    else if (l.startsWith("1 ")) { const f = l.split(" "); entries.push({ path: f.slice(8).join(" "), index: f[1]![0]!, worktree: f[1]![1]! }); }
    else if (l.startsWith("2 ")) { const f = l.split(" "); entries.push({ path: f.slice(9).join(" "), index: f[1]![0]!, worktree: f[1]![1]!, orig: parts[++i] }); }
    else if (l.startsWith("u ")) { const f = l.split(" "); entries.push({ path: f.slice(10).join(" "), index: "U", worktree: "U", conflict: true }); }
    else if (l.startsWith("? ")) entries.push({ path: l.slice(2), index: ".", worktree: "?", untracked: true });
  }
  const hasRemote = upstream ? true : (await runGit(root, ["remote"], { allowFail: true })).trim().length > 0;
  return { branch, oid, upstream, ahead, behind, hasRemote, op: operation(root), entries: entries.filter((e) => !e.path.split("/").some((p) => isSecretName(p))) };
}

export async function log(root: string, a: { limit: number; skip: number; ref?: string; path?: string }) {
  await repo(root);
  const args = ["log", `-n${a.limit}`, `--skip=${a.skip}`, "--format=%H%x1f%an%x1f%at%x1f%s%x1f%D%x1e"];
  if (a.path) args.push("--follow"); // history of one file, across renames
  if (a.ref) args.push(a.ref);
  args.push("--");
  if (a.path) args.push(a.path);
  const out = await runGit(root, args, { allowFail: true });
  return out.split("\x1e").map((r) => r.trim()).filter(Boolean).map((r) => {
    const [hash, author, at, subject, refs] = r.split("\x1f");
    return { hash, author, at: Number(at) * 1000, subject, refs: refs || "" };
  });
}

/** Content search over tracked text files (fixed string, case-insensitive). Secret-looking files are excluded. */
export async function grep(root: string, q: string) {
  await repo(root);
  const out = await runGit(root, ["grep", "-I", "--untracked", "-n", "-z", "--fixed-strings", "-i", "--no-color", "--max-count=5", "-e", q, "--", ".", ...DIFF_EXCLUDES], { allowFail: true });
  const hits: { path: string; line: number; text: string }[] = [];
  let truncated = false;
  for (const row of out.split("\n")) {
    const [path, line, ...rest] = row.split("\0");
    if (!path || !line || !/^\d+$/.test(line) || path.split("/").some((p) => isSecretName(p))) continue;
    if (hits.length >= 200) { truncated = true; break; }
    hits.push({ path, line: +line, text: rest.join("\0").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").slice(0, 300) });
  }
  return { hits, truncated };
}

export async function branches(root: string) {
  await repo(root);
  const out = await runGit(root, ["for-each-ref", "--format=%(refname:short)%1f%(HEAD)%1f%(upstream:short)%1f%(objectname:short)%1f%(refname)", "refs/heads", "refs/remotes"]);
  return out.split("\n").filter(Boolean).map((l) => {
    const [name, head, upstream, oid, full] = l.split("\x1f");
    return { name, current: head === "*", upstream: upstream || "", oid, remote: full!.startsWith("refs/remotes/") };
  }).filter((b) => !b.name!.endsWith("/HEAD"));
}

function githubRepoFromRemote(raw: string): string | null {
  let path = "";
  try {
    const url = new URL(raw);
    if (!/^(https?:|ssh:|git:)$/.test(url.protocol) || url.hostname.toLowerCase() !== "github.com") return null;
    path = url.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
  } catch {
    const match = /^(?:[^@/]+@)?github\.com:([^?#]+)$/i.exec(raw.trim());
    if (!match) return null;
    path = match[1]!.replace(/\.git$/i, "");
  }
  const parts = path.split("/");
  return parts.length === 2 && parts.every((part) => /^[A-Za-z0-9_.-]{1,100}$/.test(part) && part !== "." && part !== "..")
    ? `${parts[0]!.toLowerCase()}/${parts[1]!.toLowerCase()}` : null;
}

/** Lists remote names and GitHub repository identities without ever returning remote URLs (which can contain credentials). */
export async function remotes(root: string) {
  await repo(root);
  const names = (await runGit(root, ["remote"], { allowFail: true })).split("\n").map((name) => name.trim()).filter(Boolean);
  return Promise.all(names.map(async (name) => {
    const url = (await runGit(root, ["remote", "get-url", name], { allowFail: true })).trim();
    return { name, githubRepo: url ? githubRepoFromRemote(url) : null, host: url ? remoteHost(url) : "Unknown host" };
  }));
}

function newFileDiff(path: string, text: string): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n` +
    lines.map((l) => "+" + l).join("\n") + "\n";
}

export async function diff(root: string, a: { mode: "working" | "staged" | "commit"; path?: string; commit?: string }) {
  await repo(root);
  if (a.path && a.path.split("/").some((p) => isSecretName(p))) throw new Error("file is protected (secret)");
  const common = ["--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--find-renames"];
  const spec = a.path ? ["--", a.path] : ["--", ".", ...DIFF_EXCLUDES];
  let text: string, truncated = false;
  if (a.mode === "working") {
    const r = await exec(root, ["diff", ...common, ...spec], {});
    text = r.text; truncated = r.truncated;
    if (a.path && !text) { // possibly an untracked file: synthesize an "added" diff (no git involved)
      const st = await runGit(root, ["status", "--porcelain=v1", "-z", "--", a.path], { allowFail: true });
      if (st.startsWith("??")) {
        const f = resolveIn(root, a.path, { forRead: true });
        if (statSync(f).size > 512 * 1024) text = `diff --git a/${a.path} b/${a.path}\nBinary or large file not shown\n`;
        else { const buf = readFileSync(f); text = buf.includes(0) ? `diff --git a/${a.path} b/${a.path}\nBinary files differ\n` : newFileDiff(a.path, buf.toString("utf8")); }
      }
    }
  } else {
    const r = await exec(root, a.mode === "staged" ? ["diff", "--cached", ...common, ...spec] : ["show", "--format=", ...common, a.commit!, ...spec], {});
    text = r.text; truncated = r.truncated;
  }
  return { diff: text, truncated };
}

export async function stage(root: string, paths: string[]) { await repo(root); await runGit(root, ["add", "--", ...paths]); return {}; }
export async function unstage(root: string, paths: string[]) {
  await repo(root);
  try { await runGit(root, ["restore", "--staged", "--", ...paths]); }
  catch { await runGit(root, ["rm", "--cached", "-r", "--", ...paths]); } // no HEAD yet
  return {};
}
/** Revert unstaged edits of TRACKED files only (never deletes untracked files). */
export async function discard(root: string, paths: string[]) {
  await repo(root);
  await runGit(root, ["restore", "--worktree", "--", ...paths]);
  return {};
}
/** Commit the staged changes (this also completes a merge in progress). `amend` rewrites the last commit (keeping its message if none is given). */
export async function commit(root: string, message: string, amend = false) {
  await repo(root);
  const out = await runGit(root, ["commit", "--no-verify", ...(amend ? ["--amend"] : []), ...(message ? ["-m", message] : amend ? ["--no-edit"] : [])], { timeout: 60_000 });
  return { output: out.slice(0, 500) };
}
export async function checkout(root: string, branch: string, detach = false) { await repo(root); await runGit(root, ["switch", ...(detach ? ["--detach"] : []), branch]); return {}; }
/** Deletes a LOCAL branch only if it is fully merged (`git branch -d`); git itself refuses the checked-out branch. */
export async function deleteBranch(root: string, name: string) {
  await repo(root);
  const out = await runGit(root, ["branch", "-d", name]);
  return { output: out.slice(0, 300) };
}
export async function createBranch(root: string, name: string, from?: string) {
  await repo(root);
  await runGit(root, ["switch", "-c", name, ...(from ? [from] : [])]);
  return {};
}
export async function fetch(root: string, remote?: string) { await repo(root); await runGit(root, ["fetch", "--prune", ...(remote ? [remote] : [])], { network: true, timeout: 90_000 }); return {}; }
/**
 * Decides how to push. A branch that already tracks an upstream just pushes; a NEW branch is published with --set-upstream
 * to the only remote (or "origin" when there are several). Pure, so it can be tested without a network.
 */
export function pushPlan(o: { branch: string; upstream: string; remotes: string[]; hasCommits?: boolean }): { args: string[] } | { error: string } {
  if (!o.branch || o.branch === "(detached)") return { error: "cannot push a detached HEAD; switch to a branch first" };
  if (o.upstream) return { args: ["push"] };
  if (o.hasCommits === false) return { error: "this branch has no commits yet; commit something first" };
  // Names come from git itself, so they are already valid refs. Only block what could change the meaning of the argument:
  // a leading "-" (option), a leading "+" (force refspec), ":" (refspec separator), "..", whitespace and control characters.
  const safe = (x: string) => !!x && !/^[-+]/.test(x) && !/[:\s\x00-\x1f\x7f]/.test(x) && !x.includes("..");
  if (!o.remotes.length) return { error: "this repository has no remote; on the device run: git remote add origin <url>" };
  const remote = o.remotes.includes("origin") ? "origin" : o.remotes.length === 1 ? o.remotes[0]! : "";
  if (!remote) return { error: "this repository has several remotes and none is called origin; on the device run: git push -u <remote> " + o.branch };
  if (!safe(remote) || !safe(o.branch)) return { error: "unsafe remote or branch name; push it from the device instead" };
  return { args: ["push", "--set-upstream", remote, o.branch] };
}

export async function push(root: string, selectedRemote?: string) {
  await repo(root);
  const [branch, upstream] = await Promise.all([
    runGit(root, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true }).then((x) => x.trim()),
    runGit(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { allowFail: true }).then((x) => x.trim()),
  ]);
  let remotes: string[] = [], hasCommits = true;
  if (!upstream || selectedRemote) { // an explicit target can differ from the branch's configured upstream
    [remotes, hasCommits] = await Promise.all([
      runGit(root, ["remote"], { allowFail: true }).then((x) => x.split(String.fromCharCode(10)).map((r) => r.trim()).filter(Boolean)),
      runGit(root, ["rev-parse", "--verify", "-q", "HEAD"], { allowFail: true }).then((x) => x.trim().length > 0),
    ]);
  }
  if (selectedRemote) {
    const safeRemote = (value: string) => !!value && !/^[-+]/.test(value) && !/[:\s\x00-\x1f\x7f]/.test(value) && !value.includes("..");
    if (!safeRemote(selectedRemote) || !remotes.includes(selectedRemote)) throw new Error("selected remote is not configured in this repository");
    if (!branch || branch === "(detached)") throw new Error("cannot push a detached HEAD; switch to a branch first");
    if (!hasCommits) throw new Error("this branch has no commits yet; commit something first");
  }
  const plan = selectedRemote
    ? { args: ["push", ...(upstream ? [] : ["--set-upstream"]), selectedRemote, branch] }
    : pushPlan({ branch, upstream, remotes, hasCommits });
  if ("error" in plan) throw new Error(plan.error);
  return { output: (await runGit(root, plan.args, { network: true, timeout: 90_000 })).slice(0, 500) };
}

function safeRemoteUrl(raw: string) {
  if (!raw || raw.length > 2048 || /[\x00-\x20\x7f]/.test(raw)) return false;
  try {
    const url = new URL(raw);
    if (!url.hostname || url.password || url.search || url.hash || !url.pathname || url.pathname.split("/").some((part) => part === "..")) return false;
    if (url.protocol === "https:") return !url.username;
    if (url.protocol === "ssh:") return !url.username || /^[A-Za-z0-9._-]{1,32}$/.test(url.username);
    return false;
  } catch {
    const scp = /^(?:[A-Za-z0-9._-]{1,32}@)?[A-Za-z0-9.-]{1,253}:([A-Za-z0-9_./~+-]{1,1700})$/.exec(raw);
    return !!scp && !scp[1]!.split("/").some((part) => part === "..");
  }
}

export function safeRemoteError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/(?:https?|ssh|git):\/\/[^\s'"<>]+/gi, "[remote URL]")
    .replace(/(?:[A-Za-z0-9._-]{1,32}@)?[A-Za-z0-9.-]{1,253}:[A-Za-z0-9_./~+-]{1,1700}/g, "[remote URL]");
}

async function runRemoteGit(root: string, args: string[], opts: Opts = {}) {
  try { return await runGit(root, args, opts); }
  catch (error) { throw new Error(safeRemoteError(error)); }
}

export async function remoteAdd(root: string, name: string, url: string) {
  await repo(root);
  if (!safeRemoteUrl(url)) throw new Error("remote URL must be HTTPS or SSH, without embedded credentials");
  await runRemoteGit(root, ["remote", "add", name, url]);
  return {};
}

export async function remoteSetUrl(root: string, name: string, url: string) {
  await repo(root);
  if (!safeRemoteUrl(url)) throw new Error("remote URL must be HTTPS or SSH, without embedded credentials");
  await runRemoteGit(root, ["remote", "set-url", name, url]);
  return {};
}

export async function remoteRemove(root: string, name: string) { await repo(root); await runGit(root, ["remote", "remove", name]); return {}; }

function safeSubmoduleTarget(root: string, path: string) {
  if (relPath(path) !== path || path.split("/").some(isSecretName)) throw new Error("submodule path must be a safe workspace-relative path");
  const target = resolve(root, ...path.split("/"));
  if (inDeny(target)) throw new Error("submodule path is in a protected location");
  let parent = dirname(target);
  while (!existsSync(parent) && parent !== root) parent = dirname(parent);
  const realParent = realpathSync(parent);
  if (!isInside(root, realParent) || inDeny(realParent) || norm(realParent) !== norm(parent)) throw new Error("submodule path escapes the workspace or crosses a symlink");
  if (existsSync(target)) throw new Error("that submodule path already exists");
}

function safeConfiguredSubmodulePath(root: string, path: string) {
  if (relPath(path) !== path || path.split("/").some(isSecretName)) return false;
  const target = resolve(root, ...path.split("/"));
  if (!isInside(root, target) || inDeny(target)) return false;
  let cursor = target;
  while (!existsSync(cursor) && cursor !== root) cursor = dirname(cursor);
  try {
    const real = realpathSync(cursor);
    return isInside(root, real) && !inDeny(real) && norm(real) === norm(cursor);
  } catch { return false; }
}

function submoduleStatusMap(output: string) {
  const out = new Map<string, { state: "ready" | "uninitialized" | "changed" | "conflict"; commit: string }>();
  for (const line of output.split("\n")) {
    const m = /^([ +\-U])([0-9a-f]{40,64}) (.+)$/.exec(line.trimEnd());
    if (!m) continue;
    out.set(m[3]!, { state: m[1] === "-" ? "uninitialized" : m[1] === "+" ? "changed" : m[1] === "U" ? "conflict" : "ready", commit: m[2]! });
  }
  return out;
}

export function remoteHost(raw: string) {
  try {
    const url = new URL(raw);
    if (!/^(https:|http:|ssh:|git:)$/.test(url.protocol) || !url.hostname) return "Non-network host";
    return `${url.hostname}${url.port ? `:${url.port}` : ""}`;
  } catch {
    const scp = /^(?:[^@/]+@)?([^:]+):(.+)$/.exec(raw.trim());
    return scp ? scp[1]! : "Non-network host";
  }
}

/** Top-level .gitmodules entries with recursive checkout state; never return raw remote URLs or credentials. */
async function submoduleConfigKeys(root: string) {
  const file = join(root, ".gitmodules");
  if (!existsSync(file)) return [] as string[];
  if (!isInside(root, realpathSync(file))) throw new Error(".gitmodules points outside this workspace");
  return (await runGit(root, ["config", "--file", ".gitmodules", "--name-only", "--get-regexp", "^submodule\\..*\\.path$"], { allowFail: true }))
    .split(/\r?\n/).map((key) => key.trim()).filter(Boolean);
}

export async function submoduleList(root: string) {
  await repo(root);
  const keys = await submoduleConfigKeys(root);
  if (!keys.length) return [];
  const states = submoduleStatusMap(await runGit(root, ["submodule", "status", "--recursive"], { allowFail: true }));
  const modules = [];
  for (const key of keys) {
    const section = key.slice(0, -5);
    const [path, url, branch] = await Promise.all([
      runGit(root, ["config", "--file", ".gitmodules", "--get", key], { allowFail: true }).then((v) => v.trim()),
      runGit(root, ["config", "--file", ".gitmodules", "--get", `${section}.url`], { allowFail: true }).then((v) => v.trim()),
      runGit(root, ["config", "--file", ".gitmodules", "--get", `${section}.branch`], { allowFail: true }).then((v) => v.trim()),
    ]);
    if (!path || !url || !safeConfiguredSubmodulePath(root, path)) continue;
    const state = states.get(path) ?? { state: "uninitialized" as const, commit: "" };
    const nested = [...states.keys()].filter((candidate) => candidate.startsWith(path + "/")).length;
    modules.push({ path, host: remoteHost(url), githubRepo: githubRepoFromRemote(url), branch: /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) ? branch : "", ...state, nested });
  }
  return modules;
}

async function assertSubmoduleSelection(root: string, path?: string) {
  const [modules, keys] = await Promise.all([submoduleList(root), submoduleConfigKeys(root)]);
  if (modules.length !== keys.length) throw new Error(".gitmodules contains an unsafe or incomplete submodule entry; fix it locally before using submodule actions");
  if (path && !modules.some((module) => module.path === path)) throw new Error("no safe submodule is configured at that path");
  if (!path && !modules.length) throw new Error("this repository has no safe submodules configured");
}

export async function submoduleInit(root: string, path?: string) {
  await repo(root);
  await assertSubmoduleSelection(root, path);
  await runRemoteGit(root, ["submodule", "update", "--init", "--recursive", "--checkout", ...(path ? ["--", path] : [])], { network: true, timeout: 300_000 });
  return {};
}

export async function submoduleUpdate(root: string, mode: "recorded" | "latest", path?: string) {
  await repo(root);
  await assertSubmoduleSelection(root, path);
  await runRemoteGit(root, ["submodule", "update", "--init", "--recursive", "--checkout", ...(mode === "latest" ? ["--remote"] : []), ...(path ? ["--", path] : [])], { network: true, timeout: 300_000 });
  return {};
}

export async function submoduleSync(root: string, path?: string) {
  await repo(root);
  await assertSubmoduleSelection(root, path);
  await runRemoteGit(root, ["submodule", "sync", "--recursive", ...(path ? ["--", path] : [])]);
  return {};
}

export async function submoduleAdd(root: string, url: string, path: string, branch?: string) {
  await repo(root);
  if (!safeRemoteUrl(url)) throw new Error("submodule URL must be HTTPS or SSH, without embedded credentials");
  safeSubmoduleTarget(root, path);
  await runRemoteGit(root, ["submodule", "add", ...(branch ? ["--branch", branch] : []), "--", url, path], { network: true, timeout: 180_000 });
  return {};
}

export async function submoduleRemove(root: string, path: string) {
  await repo(root);
  const modules = await submoduleList(root);
  if (!modules.some((module) => module.path === path)) throw new Error("no submodule is configured at that path");
  if ((await runGit(root, ["status", "--porcelain=v1", "-z", "--", path], { allowFail: true })).trim())
    throw new Error("that submodule has local or staged changes; save or discard them before removing it");
  const state = submoduleStatusMap(await runGit(root, ["submodule", "status", "--", path], { allowFail: true })).get(path);
  if (!state) throw new Error("could not verify this submodule's checkout state; refresh and try again");
  if (state?.state !== "uninitialized") {
    const checkout = resolve(root, ...path.split("/"));
    if (existsSync(checkout)) {
      if (!safeConfiguredSubmodulePath(root, path)) throw new Error("submodule path resolves outside the workspace");
      if (!statSync(checkout).isDirectory()) throw new Error("submodule checkout is not a directory");
      const changes = await exec(checkout, ["status", "--porcelain=v1", "--untracked-files=all"], { allowFail: true });
      if (changes.code !== 0) throw new Error("could not verify the submodule working tree; remove it from the device after checking its contents");
      if (changes.text.trim()) throw new Error("that submodule has local or untracked changes; save or discard them before removing it");
    }
    await runGit(root, ["submodule", "deinit", "--", path]);
  }
  await runGit(root, ["rm", "--", path]);
  return {};
}

/** Publish an approved branch without checking it out or changing the user's current branch. */
export async function pushBranch(root: string, branch: string, selectedRemote?: string) {
  if (refName(branch) !== branch) throw new Error("unsafe branch name; push it from the device instead");
  await repo(root);
  const exists = await exec(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true });
  if (exists.code !== 0) throw new Error(`local branch ${branch} no longer exists`);
  const remotes = (await runGit(root, ["remote"], { allowFail: true })).split("\n").map((remote) => remote.trim()).filter(Boolean);
  const safeRemote = (value: string) => !!value && !/^[-+]/.test(value) && !/[:\s\x00-\x1f\x7f]/.test(value) && !value.includes("..");
  if (selectedRemote && (!safeRemote(selectedRemote) || !remotes.includes(selectedRemote))) throw new Error("selected remote is not configured in this repository");
  const plan = selectedRemote
    ? { args: ["push", "--set-upstream", selectedRemote, branch] }
    : pushPlan({ branch, upstream: "", remotes, hasCommits: true });
  if ("error" in plan) throw new Error(plan.error);
  const remote = plan.args.includes("--set-upstream") ? plan.args[3]! : plan.args[1]!;
  const output = await runGit(root, plan.args, { network: true, timeout: 90_000 });
  return { remote, output: output.slice(0, 500) };
}

/**
 * An image file as it is in HEAD or in the index (not the working copy), for before/after previews. Images only, the same secret-name
 * rule as every read, bounded size. `missing` when the file does not exist at that point (a new or deleted file).
 */
export async function blobImage(root: string, rel: string, rev: string) {
  if (!BLOB_REV.test(rev)) throw new Error("bad revision"); // validated on the server too; this is the last line of defence
  await repo(root);
  const ext = (rel.split(".").pop() ?? "").toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) throw new Error("only image files can be previewed");
  if (rel.split("/").some((part) => isSecretName(part))) throw new Error("file is protected (secret)");
  if (inDeny(resolve(root, ...rel.split("/")))) throw new Error("protected location"); // (the folder may no longer exist, so no realpath here)
  const r = await exec(root, ["show", rev === "index" ? `:${rel}` : `${rev}:${rel}`], { allowFail: true, timeout: 15_000 });
  if (r.code !== 0) return { path: rel, mime, size: 0, missing: true, tooLarge: false, data: "" };
  if (r.truncated) return { path: rel, mime, size: r.buf.length, missing: false, tooLarge: true, data: "" };
  return { path: rel, mime, size: r.buf.length, missing: false, tooLarge: false, data: r.buf.toString("base64") };
}
