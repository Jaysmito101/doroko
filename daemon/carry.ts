import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { CAL_LIMITS } from "../shared/calendar.ts";
import { CARRY, CARRY_BRANCH, CLONE_URL, OID, type CarryLook, type CarryResult } from "../shared/carry.ts";
import { refName, relPath } from "../shared/rpc.ts";
import { active, claim, release } from "./agentlock.ts";
import { exec, isRepoRoot, operation, auditRepo, remoteHost, repo, runGit, safeRemoteError } from "./git.ts";
import { agentPolicy, filesPolicy, isSecretName, ownerPolicy, resolveWriteTarget } from "./policy.ts";
import { load, type Workspace } from "./workspaces.ts";
import { treeNow } from "./worktree.ts";

/**
 * The files of a handover. The working folder of one copy of a repository (its uncommitted changes, and the commits the other copy does not
 * have) goes to the other copy, as a patch through the owner's browser or over a temporary branch on a remote both have. Nothing here
 * overwrites work: what was changed at the target goes into a stash first, a conflict stays a conflict, and a failure puts it all back.
 * Secret files (.env, keys) and ignored files never travel.
 */
const SLOW = 120_000, MAX_PATCH = 60 * 1024 * 1024;
const isSecret = (path: string) => path.split("/").some(isSecretName);
const but = (paths: string[]) => {
  if (paths.length > 200) throw new Error("too many secret files changed in this workspace to leave them out safely");
  return paths.map((p) => `:(exclude,literal)${p}`);
};

/** Line endings the way the owner's git writes them here: git.ts turns the conversion off, which would make every file differ on Windows. */
export async function eol(root: string): Promise<string[]> {
  const set = (await runGit(root, ["config", "--get-all", "core.autocrlf"], { allowFail: true })).trim().toLowerCase().split(/\s+/).slice(0, -1).pop() ?? ""; // the last one is git.ts's own
  return ["-c", `core.autocrlf=${/^(true|yes|on|1)$/.test(set) ? "true" : set === "input" ? "input" : "false"}`];
}
async function changed(root: string, conf: string[]): Promise<string[]> {
  const out = await runGit(root, [...conf, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all"], { timeout: SLOW, maxOut: 16 * 1024 * 1024 });
  return out.split("\0").filter(Boolean).map((l) => l.slice(3));
}
const commitAt = async (root: string, ref: string) => { const id = (await runGit(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { allowFail: true })).trim(); return OID.test(id) ? id : ""; };
const contains = async (root: string, old: string, tip: string) => (await exec(root, ["merge-base", "--is-ancestor", old, tip], { allowFail: true })).code === 0;
const current = async (root: string) => (await runGit(root, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true })).trim();

async function remotesOf(root: string) {
  const names = (await runGit(root, ["remote"], { allowFail: true })).split("\n").map((x) => x.trim()).filter((x) => refName(x) === x);
  const all = await Promise.all(names.slice(0, 20).map(async (name) => {
    const url = (await runGit(root, ["remote", "get-url", name], { allowFail: true })).trim(), id = remoteId(url), clone = cloneUrl(url);
    return id ? { name, key: createHash("sha256").update(id).digest("hex").slice(0, 32), host: remoteHost(url), ...(clone ? { clone } : {}) } : null;
  }));
  return all.filter((x) => x !== null);
}
/** The same repository whichever way it is reached (https, ssh, with or without a user name or ".git"). Null for a folder. */
export function remoteId(raw: string): string | null {
  let host = "", path = "";
  try {
    const u = new URL(raw);
    if (!/^(https?|ssh|git):$/.test(u.protocol)) return null;
    host = u.protocol === "ssh:" ? u.hostname : u.host; path = u.pathname; // an ssh port says nothing about the web address
  } catch {
    const m = /^(?:[^@/\\]+@)?([^:/\\]{2,}):(.+)$/.exec(raw);
    if (!m) return null;
    host = m[1]!; path = m[2]!;
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return host && path ? `${host}/${path}`.toLowerCase() : null;
}

/** Where another device can clone it from: the https address, also for an ssh remote, never with a user name or password. */
export function cloneUrl(raw: string): string | undefined {
  let url = "";
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") url = `https://${u.host}${u.pathname}`;
    else if (u.protocol === "ssh:") url = `https://${u.hostname}${u.pathname}`;
  } catch {
    const m = /^(?:[^@/\\]+@)?([^:/\\]{2,}):\/?(.+)$/.exec(raw);
    if (m) url = `https://${m[1]}/${m[2]}`;
  }
  return url.length <= 300 && CLONE_URL.test(url) && !url.includes("..") ? url : undefined;
}

/** How this copy stands; with `ask` (the other copy's branch and commits) also what both have. */
export async function look(w: Workspace, ask?: { branch: string; commits: string[] }): Promise<CarryLook> {
  const root = w.path;
  if (!(await isRepoRoot(root))) return { repo: false, branch: "", commits: [], changes: 0, remotes: [], busy: false };
  await auditRepo(root);
  const conf = await eol(root), head = await commitAt(root, "HEAD");
  const [list, files, remotes, branch] = await Promise.all([
    head ? runGit(root, ["rev-list", "-n", String(CARRY.commits), head]) : "", changed(root, conf), remotesOf(root), current(root),
  ]);
  const out: CarryLook = { repo: true, branch: refName(branch) ?? "", commits: list.split("\n").filter(Boolean), changes: files.filter((f) => !isSecret(f)).length, remotes, busy: !!active(w.id), ...(existsSync(join(root, ".gitmodules")) ? { modules: true as const } : {}) };
  if (!ask || !head) return out;
  const tip = ask.branch ? await commitAt(root, `refs/heads/${ask.branch}`) : head;
  const known = new Set((await runGit(root, ["rev-list", "-n", "40000", ...(tip ? [tip] : ["HEAD", "--branches", "--remotes", "--tags"])], { timeout: SLOW })).split("\n"));
  const base = ask.commits.find((c) => known.has(c)) ?? "";
  return { ...out, base, ahead: !!tip && tip !== base };
}

/** The workspaces here that are copies of the same repository: they share a remote, or its history. */
export async function find(a: { keys: string[]; commit?: string }): Promise<string[]> {
  const hits = await Promise.all(load().slice(0, CARRY.find).map(async (w) => {
    try {
      if (!(await isRepoRoot(w.path))) return "";
      if ((await remotesOf(w.path)).some((r) => a.keys.includes(r.key))) return w.id;
      return a.commit && await commitAt(w.path, a.commit) ? w.id : "";
    } catch { return ""; }
  }));
  return hits.filter(Boolean);
}

/** The folder as it is now, as a git tree. The branch, the staged files and the folder itself are not touched. */
export async function snapshot(root: string): Promise<{ head: string; tree: string }> {
  await repo(root);
  const op = operation(root);
  if (op) throw new Error(`a ${op} is in progress in this workspace; finish it before its files can move`);
  if ((await runGit(root, ["ls-files", "-u"])).trim()) throw new Error("this workspace has unresolved conflicts; resolve them before its files can move");
  const head = await commitAt(root, "HEAD");
  if (!head) throw new Error("this repository has no commits yet");
  const conf = await eol(root);
  return { head, tree: await treeNow(root, { conf, leaveOut: but((await changed(root, conf)).filter(isSecret)) }) };
}
export async function patchOf(root: string, from: string, to: string): Promise<Buffer> {
  const names = (await runGit(root, ["diff", "--name-only", "--no-renames", "-z", from, to], { timeout: SLOW, maxOut: 16 * 1024 * 1024 })).split("\0").filter(Boolean);
  const r = await exec(root, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all", from, to, "--", ".", ...but(names.filter(isSecret))], { timeout: SLOW, maxOut: MAX_PATCH });
  if (r.truncated) throw new Error("the changes are too large to move with a handover; commit and push them instead");
  return r.buf;
}

/** Everything since `base` (a commit the other copy has) as one packed patch. */
export async function pack(root: string, base: string) {
  const { head, tree } = await snapshot(root);
  if (!(await commitAt(root, base)) || !(await contains(root, base, head))) throw new Error("the two copies of the repository no longer match; try again");
  const data = gzipSync(await patchOf(root, base, tree));
  if (data.length > CAL_LIMITS.handover) throw new Error("the changes are too large for a patch; use a temporary branch");
  return { data: data.toString("base64") };
}

/** Temporary branches this device pushed: only these can be deleted through here, and a forgotten one goes by itself. */
const pushed = new Map<string, { root: string; remote: string; timer: ReturnType<typeof setTimeout> }>();
const FORGOTTEN_MS = 15 * 60_000;

export async function push(root: string, remote: string) {
  const { head, tree } = await snapshot(root);
  return pushSnapshot(root, remote, head, tree);
}

export async function pushSnapshot(root: string, remote: string, head: string, tree: string) {
  if (!(await remotesOf(root)).some((r) => r.name === remote)) throw new Error("that remote is not set up in this repository");
  const commit = (await runGit(root, ["-c", "user.name=Doroko", "-c", "user.email=doroko@localhost", "commit-tree", tree, "-p", head, "-m", "Uncommitted changes, on their way to another device"])).trim();
  const branch = `doroko/handover-${randomBytes(8).toString("hex")}`;
  const timer = setTimeout(() => { void drop(root, branch).catch(() => {}); }, FORGOTTEN_MS); timer.unref?.();
  pushed.set(branch, { root, remote, timer });
  try { await runGit(root, ["push", "--no-follow-tags", "--recurse-submodules=no", remote, `${commit}:refs/heads/${branch}`], { network: true, timeout: 90_000 }); }
  catch (e) { void drop(root, branch).catch(() => {}); throw new Error(safeRemoteError(e)); } // it may have arrived all the same
  return { branch, commit };
}
export async function drop(root: string, branch: string) {
  const p = pushed.get(branch);
  if (!p || p.root !== root || !CARRY_BRANCH.test(branch)) throw new Error("not a temporary branch of this device");
  try { await runGit(root, ["push", "--recurse-submodules=no", p.remote, "--delete", `refs/heads/${branch}`], { network: true, timeout: 60_000 }); }
  catch (e) { throw new Error(`the temporary branch ${branch} could not be deleted from ${p.remote}: ${safeRemoteError(e)}`); }
  clearTimeout(p.timer); pushed.delete(branch);
  return {};
}

const applying = new Set<string>();
export type Incoming = { branch?: string; from: string } & ({ patch: Buffer; base: string } | { remote: string; temp: string; commit: string });

/** Put the other copy's folder into this one, on the same branch, as uncommitted changes. */
export async function apply(w: Workspace, a: Incoming, after?: (result: CarryResult) => Promise<void>): Promise<CarryResult> {
  const root = w.path;
  if ("patch" in a && !filesPolicy().write && !agentPolicy().enabled) throw new Error("this device takes no files: file editing and agents are both off there");
  if ("temp" in a && !ownerPolicy().gitNetwork) throw new Error("network git operations are switched off on this device (the owner can change that there: doroko network on)");
  if (active(w.id) || applying.has(root)) throw new Error("an agent is working in that workspace; wait until it is done");
  const dir = mkdtempSync(join(tmpdir(), "doroko-carry-"));
  const owner = "carry:" + dir;
  try {
    claim(owner, "handover", w.id, "all");
    applying.add(root);
    await repo(root);
    const op = operation(root);
    if (op || (await runGit(root, ["ls-files", "-u"])).trim()) throw new Error(`${op ? `a ${op} is in progress` : "there are unresolved conflicts"} in that workspace; finish that first`);
    const began = await commitAt(root, "HEAD"), start = await current(root), conf = await eol(root);
    if (!began) throw new Error("the repository there has no commits yet");
    let tip = "";
    if ("temp" in a) {
      if (!(await remotesOf(root)).some((r) => r.name === a.remote)) throw new Error("that remote is not set up in this repository");
      try { await runGit(root, ["fetch", "--no-tags", "--refmap=", "--no-recurse-submodules", a.remote, `refs/heads/${a.temp}`], { network: true, timeout: 90_000 }); }
      catch (e) { throw new Error(safeRemoteError(e)); }
      tip = await commitAt(root, `${a.commit}^`);
      if (!tip) throw new Error("the temporary branch did not arrive whole");
    } else if (!(await commitAt(root, a.base))) throw new Error("the two copies of the repository no longer match; try again");

    // From here on something changes: `back` holds how to undo each step, the last one first.
    const back: (() => Promise<unknown>)[] = [];
    let stash: string | undefined, commits = 0;
    try {
      const mine = await changed(root, conf);
      if (mine.some((f) => !isSecret(f))) {
        const before = await commitAt(root, "refs/stash"), name = `Before the handover from ${a.from}`;
        await runGit(root, [...conf, "stash", "push", "-u", "-m", name, "--", ".", ...but(mine.filter(isSecret))], { timeout: SLOW });
        if (await commitAt(root, "refs/stash") !== before) { stash = name; back.push(() => runGit(root, [...conf, "stash", "pop", "--index"], { timeout: SLOW })); }
      }
      if (a.branch && a.branch !== start) {
        const at = await commitAt(root, `refs/heads/${a.branch}`), from = tip || ("base" in a ? a.base : "");
        await runGit(root, [...conf, "switch", "--no-track", ...(at ? [a.branch] : ["-c", a.branch, from])].filter((x) => !(at && x === "--no-track")), { timeout: SLOW });
        back.push(async () => {
          await runGit(root, [...conf, "switch", ...(start ? [start] : ["--detach", began])], { timeout: SLOW });
          if (!at) await runGit(root, ["update-ref", "-d", `refs/heads/${a.branch}`, from]);
        });
      }
      const here = await commitAt(root, "HEAD");
      if (tip && here !== tip && await contains(root, here, tip)) {
        commits = Number((await runGit(root, ["rev-list", "--count", `${here}..${tip}`])).trim()) || 0;
        await runGit(root, [...conf, "merge", "--ff-only", tip], { timeout: SLOW });
        back.push(() => runGit(root, [...conf, "reset", "--keep", here], { timeout: SLOW }));
      }
      let patch: Buffer;
      if ("patch" in a) patch = a.patch;
      else {
        const base = (await runGit(root, ["merge-base", "HEAD", tip], { allowFail: true })).trim().split("\n")[0]!;
        if (!OID.test(base)) throw new Error("the two copies share no history");
        patch = await patchOf(root, base, a.commit);
      }
      const branch = await current(root);
      if (!patch.length) {
        const result = { branch, files: 0, commits, conflicts: [], ...(stash ? { stash } : {}) };
        await after?.(result);
        return result;
      }
      const file = join(dir, "changes.patch");
      writeFileSync(file, patch, { mode: 0o600 });
      const files = (await runGit(root, ["apply", "--numstat", "-z", file], { timeout: SLOW, maxOut: 16 * 1024 * 1024 })).split("\0").filter(Boolean).map((l) => l.split("\t").slice(2).join("\t"));
      for (const f of files) { // the same rules as for any file written from a browser
        const rel = relPath(f);
        if (!rel || rel !== f || isSecret(rel)) throw new Error(`"${f.slice(0, 120)}" cannot be moved`);
        resolveWriteTarget(root, rel);
      }
      await runGit(root, [...conf, "update-index", "-q", "--refresh"], { allowFail: true, timeout: SLOW }); // git apply trusts the recorded file times
      // git checks before it writes, but a file it cannot write half way leaves the ones before it: those go back too.
      const known = new Set((await runGit(root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"], { timeout: SLOW, maxOut: 64 * 1024 * 1024 })).split("\0"));
      const old = files.filter((f) => known.has(f)), fresh = files.filter((f) => !known.has(f) && !existsSync(join(root, f)));
      back.push(async () => {
        await runGit(root, [...conf, "reset", "-q"], { timeout: SLOW });
        for (const f of fresh) rmSync(join(root, f), { force: true });
        for (let i = 0; i < old.length; i += 100) await runGit(root, [...conf, "restore", "--source=HEAD", "--worktree", "--", ...old.slice(i, i + 100).map((f) => `:(literal)${f}`)], { timeout: SLOW });
      });
      const r = await exec(root, [...conf, "apply", "--3way", "--whitespace=nowarn", file], { allowFail: true, timeout: SLOW });
      const conflicts = (await runGit(root, ["diff", "--name-only", "--diff-filter=U", "-z"], { allowFail: true })).split("\0").filter(Boolean);
      if (r.code !== 0 && !conflicts.length) throw new Error(`the changes do not fit there: ${(r.err || r.text).trim().slice(0, 200)}`);
      if (!conflicts.length) await runGit(root, [...conf, "reset", "-q"], { timeout: SLOW }); // uncommitted, not staged
      const result = { branch, files: files.length, commits, conflicts: [...new Set(conflicts)].slice(0, 200), ...(stash ? { stash } : {}) };
      await after?.(result);
      return result;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      try { while (back.length) await back.pop()!(); }
      catch { throw new Error(`${why.slice(0, 220)} (putting the workspace back also failed${stash ? `: its own changes are in the stash "${stash}"` : ""})`); }
      throw new Error(why);
    }
  } finally { release(owner); applying.delete(root); rmSync(dir, { recursive: true, force: true }); }
}

/** An uploaded patch, unpacked (never more than a patch may be). */
export const unpack = (data: string) => { try { return gunzipSync(Buffer.from(data, "base64"), { maxOutputLength: MAX_PATCH }); } catch { throw new Error("the changes did not arrive whole"); } };
