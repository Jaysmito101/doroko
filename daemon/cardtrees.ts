import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as lock from "./agentlock.ts";
import { writeAtomic } from "./atomicfile.ts";
import { eol, snapshot } from "./carry.ts";
import { exec, isRepoRoot, operation, runGit } from "./git.ts";
import * as pr from "./cardpr.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { isInside } from "./policy.ts";
import { get, type Workspace } from "./workspaces.ts";

/**
 * Every card has its own branch, checked out in its own copy of the project: a Git worktree in Doroko's folder. The branch starts at the last commit of the
 * workspace; each worker's changes become a commit on it. Its workers change only that copy, so a revision holds only their work and cards run side by
 * side. When the card is done, the channel's coordinator merges the approved revision into the branch the card started from (never a push), and the copy
 * and the branch are deleted. Or it is pushed to GitHub as a pull request (cardpr.ts): then only the copy goes, as the branch is needed if more is asked for there. The same when the board leaves the branch to the person, pushed or not. A merge that does not fit touches nothing: the copy is brought up to date for the next worker, with the conflicts marked.
 */
type Meta = {
  ws: string; at: number;
  /** "#12 Page the board" */ name: string;
  branch: string; /** The branch of the workspace it started from and goes back to. */ from?: string;
  /** The commit its changes are counted from. */ base: string;
  /** Its last commit. */ tip: string;
  /** It did not fit the workspace in these files. */ clash?: string[];
  /** The commit it has to fit, when that is not the branch here. */ to?: string;
  /** Its last commit that went into a pull request, or that was left on its branch. */ pr?: string; /** The branch is the person's now: it is never deleted here. */ stays?: true;
  /** What was said on its pull request (cardreview.ts): comments that were taken up, rounds that were handed on, and those that were answered. */ talk?: Omit<Talk, "from">; /** Its pull request is merged. */ settled?: true;
  /** From 0.5.47: the commit of the revision it had then. */ first?: string;
  /** It is merged: only the folder and the branch may be left. */ over?: true;
};
export type Talk = { heard: string[]; offered: { token: string; ids: string[] }[]; answered: string[]; /** The branch it is for. */ from?: string };
export type Copy = { path: string; branch: string; /** What its changes are counted from. */ head: string; tree: string; /** Files with conflicts to resolve. */ clash?: string[]; /** Changes in the workspace nobody committed: they are not in the copy. */ dirty: number };
export type Merged = { files: number; conflicts: string[]; /** The merge. */ commit?: string; /** Where it went. */ into?: string; /** The branch stays: it has more than what was approved. */ kept?: string; /** The pull request it is in. */ pr?: pr.Pull; /** Nothing was merged: it is on this branch, here and on that remote. */ left?: { branch: string; remote?: string } };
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
const one = async (root: string, args: string[]) => (await runGit(root, args, { allowFail: true })).trim() || undefined;
const commitOf = (root: string, ref: string) => one(root, ["rev-parse", "-q", "--verify", ref + "^{commit}"]);
const treeOf = async (root: string, at: string) => (await runGit(root, ["rev-parse", "--verify", at + "^{tree}"])).trim();
const within = async (root: string, old: string, tip: string) => (await exec(root, ["merge-base", "--is-ancestor", old, tip], { allowFail: true })).code === 0;
const here = (root: string) => one(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
const ref = (branch: string) => "refs/heads/" + branch;
const short = (id: string) => id.slice(0, 9);
/** In the person's name, as set up in Git on this device. */
async function commit(root: string, tree: string, parents: string[], what: string) {
  const who = await one(root, ["config", "user.name"]) && await one(root, ["config", "user.email"]) ? [] : ["-c", "user.name=Doroko", "-c", "user.email=doroko@localhost"];
  const id = (await runGit(root, [...who, "commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", what])).trim();
  if (!OID.test(id)) throw new Error("Git could not record the files");
  return id;
}
/** What the two commits give together. With conflicts the tree has them marked in the files. */
async function merge(root: string, ours: string, theirs: string, base?: string): Promise<{ tree: string; clash: string[] }> {
  const r = await exec(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ...(base ? ["--merge-base=" + base] : []), ours, theirs], { allowFail: true, timeout: SLOW });
  const [tree = "", ...files] = r.text.split("\0");
  if (r.code > 1 || !OID.test(tree.trim())) throw new Error("Git could not merge the changes" + (r.err ? ": " + r.err.trim().slice(0, 160) : ""));
  const clash = [...new Set(files.filter(Boolean))].slice(0, 200);
  return { tree: tree.trim(), clash: r.code ? clash.length ? clash : ["(unknown file)"] : [] };
}
async function add(w: Workspace, path: string, how: string[]) {
  await wipe(w, path);
  mkdirSync(join(home(), w.id), { recursive: true, mode: 0o700 });
  await runGit(w.path, [...LONG, ...await eol(w.path), "worktree", "add", ...how], { timeout: SLOW });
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

/** "card/12-page-the-board"; with a bit of its key when another channel has the same. */
async function freeName(w: Workspace, key: string, name: string) {
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "") || key;
  const start = (await commitOf(w.path, ref("card")) ? "card-" : "card/") + slug;
  for (const end of ["", "-" + key.slice(0, 4), "-" + key]) if (!(await commitOf(w.path, ref(start + end)))) return start + end;
  throw new Error(`the branch ${start} is there already`);
}
/** What is in the copy becomes a commit on its branch, whatever the worker did with branches there. */
async function save(path: string, m: Meta, tree: string): Promise<Meta> {
  const tip = await commitOf(path, ref(m.branch)) ?? m.tip, next = await treeOf(path, tip) === tree ? tip : await commit(path, tree, [tip], m.name);
  await runGit(path, ["update-ref", ref(m.branch), next]);
  await runGit(path, ["symbolic-ref", "HEAD", ref(m.branch)]);
  await runGit(path, ["reset", "-q", "--mixed"], { timeout: SLOW, allowFail: true });
  return { ...m, tip: next, at: Date.now() };
}

/** Copies of 0.5.47 had no branch, and stood on a commit with the changes the person had not committed. The card's own changes get a branch; theirs stay out of it. */
type Old = { ws: string; at: number; head: string; base: string; tree: string; last?: string; clash?: string[] };
async function upgrade(w: Workspace, key: string, name: string, tree?: string): Promise<Meta> {
  const old = read(w.id, key) as unknown as Old, path = placeOf(w.id, key), files = tree ?? (existsSync(path) ? (await snapshot(path)).tree : old.last ?? old.tree);
  const r = old.base === old.head ? { tree: files, clash: [] } : await merge(w.path, old.head, await commit(w.path, files, [old.base], name), old.base);
  const from = await here(w.path), branch = await freeName(w, key, name);
  const tip = await treeOf(w.path, old.head) === r.tree ? old.head : await commit(w.path, r.tree, [old.head], name);
  await runGit(w.path, ["branch", "--no-track", branch, tip]);
  if (existsSync(path)) { await runGit(path, ["symbolic-ref", "HEAD", ref(branch)]); await runGit(path, ["reset", "-q", "--mixed"], { timeout: SLOW, allowFail: true }); }
  const clash = [...new Set([...old.clash ?? [], ...r.clash])], m: Meta = { ws: w.id, at: Date.now(), name, branch, ...(from ? { from } : {}), base: old.head, tip, first: tip, ...(clash.length ? { clash } : {}) };
  write(w.id, key, m);
  return m;
}

/** The copy of a card, made or brought up to date. Nothing where Git cannot make one: the worker then uses the workspace itself. */
export const prepare = (w: Workspace, key: string, name: string): Promise<Copy | undefined> => inTurn(w.id, async () => {
  if (!(await isRepoRoot(w.path)) || existsSync(join(w.path, ".gitmodules"))) return;
  const path = placeOf(w.id, key), head = await commitOf(w.path, "HEAD");
  if (!head) return; // no commit yet
  let m = read(w.id, key), marked: string[] = [];
  if (m?.branch && !m.over && !existsSync(path) && await here(w.path) === m.branch) throw new Error(`${w.name} is on the card's branch ${m.branch}: switch it to another branch first`);
  if (m && !m.over && !m.branch) {
    m = await upgrade(w, key, name);
    if (existsSync(path)) await runGit(path, [...LONG, ...await eol(path), "reset", "-q", "--hard"], { timeout: SLOW }); // all of it is on the branch
  }
  if (m?.pr && !existsSync(path) && await within(w.path, m.pr, head)) { await gone(w, key); m = undefined; } // its pull request was merged
  if (!m || m.over) {
    const branch = await freeName(w, key, name), from = await here(w.path);
    await add(w, path, ["--no-track", "-b", branch, path, head]);
    m = { ws: w.id, at: Date.now(), name, branch, ...(from ? { from } : {}), base: head, tip: head };
  } else {
    if (!existsSync(path)) {
      if (!(await commitOf(w.path, ref(m.branch)))) await runGit(w.path, ["branch", "--no-track", m.branch, m.tip]);
      await add(w, path, [path, m.branch]);
    }
    if (m.clash) {
      m = await save(path, m, (await snapshot(path)).tree);
      const to = m.to && await commitOf(w.path, m.to) || (m.from && await commitOf(w.path, ref(m.from))) || head, r = await merge(w.path, m.tip, to);
      const tip = await commit(path, r.tree, [m.tip, to], `Merge ${m.from ?? short(to)} into ${m.branch}${r.clash.length ? "\n\nWith conflicts, resolved in the next commit." : ""}`);
      await runGit(path, [...LONG, ...await eol(path), "reset", "-q", "--hard", tip], { timeout: SLOW });
      const { clash: _, to: _to, ...rest } = m;
      m = { ...rest, base: to, tip }; marked = r.clash;
    }
    const { pr: _pr, stays: _stays, ...rest } = m;
    m = { ...rest, name, at: Date.now() };
  }
  write(w.id, key, m);
  const dirty = (await runGit(w.path, [...await eol(w.path), "status", "--porcelain", "-z", "--no-renames"], { timeout: SLOW })).split("\0").filter(Boolean).length;
  return { path: realpathSync(path), branch: m.branch, head: m.base, tree: await treeOf(w.path, m.base), dirty, ...(marked.length ? { clash: marked } : {}) };
});
/** How a worker left it: a commit on its branch. */
export const left = (ws: string, key: string, tree: string): Promise<string> => inTurn(ws, async () => {
  const m = read(ws, key);
  if (!m) throw new Error("the card's copy is missing");
  const next = await save(placeOf(ws, key), m, tree);
  write(ws, key, next);
  return next.tip;
});

/** The card is done: the approved commit is merged into the branch the card started from, then the copy and its branch go. Changes nobody committed stay as they are, or nothing happens. */
export const land = (w: Workspace, key: string, rev: { commit?: string; /** Of a revision of 0.5.47. */ tree?: string; name: string }): Promise<Merged> => inTurn(w.id, async () => {
  let m = read(w.id, key);
  if (!m) throw new Error("the card's copy is missing on this device");
  if (m.over) { await gone(w, key).catch(() => {}); return { files: 0, conflicts: [] }; } // it was merged before
  if (!m.branch) m = await upgrade(w, key, rev.name, rev.tree);
  if (m.clash && !rev.commit) return { files: 0, conflicts: m.clash };
  const approved = rev.commit ?? m.first;
  if (!approved) throw new Error("this revision has no commit");
  const owner = "land:" + key;
  lock.claim(owner, "handover", w.id, "channel");
  let out: Merged;
  try {
    const op = operation(w.path), at = await here(w.path), into = m.from ?? at;
    if (op) throw new Error(`a ${op} is under way in ${w.name}; it has to be finished first`);
    if (m.from && at !== m.from && await commitOf(w.path, ref(m.from))) throw new Error(`${w.name} is on ${at ?? "no branch"}, but this card belongs to ${m.from}: switch back to ${m.from} first`);
    const head = (await commitOf(w.path, "HEAD"))!;
    if (await within(w.path, approved, head)) out = { files: 0, conflicts: [], into };
    else {
      const r = await merge(w.path, head, approved);
      if (r.clash.length) { write(w.id, key, { ...m, clash: r.clash, at: Date.now() }); return { files: 0, conflicts: r.clash }; }
      const id = await commit(w.path, r.tree, [head, approved], `Merge card ${m.name}`);
      const files = (await runGit(w.path, ["diff", "--name-only", "--no-renames", "-z", head, id], { timeout: SLOW })).split("\0").filter(Boolean);
      // Moves the branch and the files in one go. Git refuses it when it would overwrite something that is not committed.
      const done = await exec(w.path, [...LONG, ...await eol(w.path), "-c", "merge.autoStash=false", "-c", "merge.verifySignatures=false", "merge", "-q", "--ff-only", id], { allowFail: true, timeout: SLOW });
      if (done.code) {
        const why = [...done.err.matchAll(/^\t(.+)$/gm)].map((x) => x[1]!);
        throw new Error(why.length ? `${w.name} has changes that are not committed in ${why.slice(0, 5).join(", ")}${why.length > 5 ? ` and ${why.length - 5} more` : ""}: commit or stash them first` : "Git refused the merge: " + done.err.trim().slice(0, 160));
      }
      out = { files: files.length, conflicts: [], commit: short(id), into };
    }
    write(w.id, key, { ...m, over: true, at: Date.now() });
  } finally { lock.release(owner); }
  const kept = await gone(w, key).catch(() => undefined); // a program may still have it open: tidy() comes back for it
  return { ...out, ...(kept ? { kept } : {}) };
});
type Rev = { commit?: string; /** Of a revision of 0.5.47. */ tree?: string; name: string };
/** The card's branch and the commit that was approved on it, or why there is nothing to do. */
async function approvedOf(w: Workspace, key: string, rev: Rev): Promise<Merged | { m: Meta; approved: string }> {
  let m = read(w.id, key);
  if (!m) throw new Error("the card's copy is missing on this device");
  if (m.over) { await gone(w, key).catch(() => {}); return { files: 0, conflicts: [] }; } // it was merged before
  if (lock.active(lockOf(key))) throw new Error("a worker is still on it");
  if (!m.branch) m = await upgrade(w, key, rev.name, rev.tree);
  if (m.clash && !rev.commit) return { files: 0, conflicts: m.clash };
  const approved = rev.commit ?? m.first;
  if (!approved) throw new Error("this revision has no commit");
  return { m, approved };
}
/** Commits the person has not pushed would be published with the card, and nobody approved those here. */
function unpublished(n: number, from: string, where: string, what: string) {
  if (n) throw new Error(`${from} has ${n} ${n === 1 ? "commit" : "commits"} that ${n === 1 ? "is" : "are"} not on ${where}, and ${what} would publish ${n === 1 ? "it" : "them"} too: push ${from} first`);
}
/** The card is finished and its branch is the person's now: nothing is merged, and only the copy goes. With `push` the approved commit goes to the workspace's remote first. */
export const leave = (w: Workspace, key: string, rev: Rev, push = false): Promise<Merged> => inTurn(w.id, async () => {
  const x = await approvedOf(w, key, rev);
  if ("conflicts" in x) return x;
  const { m, approved } = x, to = push ? await pr.remoteOf(w.path, m.from) : undefined;
  if (to) {
    unpublished(Number((await runGit(w.path, ["rev-list", "--count", m.base, "--not", "--remotes=" + to.name])).trim()), m.from ?? "the workspace", to.name, "the push");
    await pr.push(w.path, to, approved, m.branch);
  }
  const files = (await runGit(w.path, ["diff", "--name-only", "--no-renames", "-z", m.base, approved], { timeout: SLOW })).split("\0").filter(Boolean);
  write(w.id, key, { ...m, pr: approved, stays: true, at: Date.now() });
  await closeCopy(w, key).catch(() => {}); // a program may still have it open: tidy() comes back for it
  const tip = await commitOf(w.path, ref(m.branch));
  return { files: files.length, conflicts: [], commit: short(approved), left: { branch: m.branch, ...(to ? { remote: to.name } : {}) }, ...(tip && tip !== approved ? { kept: m.branch } : {}) };
});
/** The card is finished: the approved commit becomes a pull request for the branch the card started from, or goes into the one it has. Nothing changes in the workspace. */
export const propose = (w: Workspace, key: string, rev: Rev & { title: string; text: string }): Promise<Merged> => inTurn(w.id, async () => {
  const x = await approvedOf(w, key, rev);
  if ("conflicts" in x) return x;
  const { m, approved } = x;
  const hub = await pr.hubOf(w.path, m.from), { main } = await pr.reach(hub), into = m.from ?? main, onto = await pr.fetchBase(w.path, hub, into);
  unpublished(Number((await runGit(w.path, ["rev-list", "--count", m.base, "^" + onto])).trim()), into, "GitHub", "the pull request");
  let out: Merged;
  if (await within(w.path, approved, onto)) out = { files: 0, conflicts: [], into };
  else {
    const r = await merge(w.path, onto, approved);
    if (r.clash.length) { write(w.id, key, { ...m, clash: r.clash, to: onto, at: Date.now() }); return { files: 0, conflicts: r.clash }; }
    const files = (await runGit(w.path, ["diff", "--name-only", "--no-renames", "-z", onto, r.tree], { timeout: SLOW })).split("\0").filter(Boolean);
    await pr.push(w.path, pr.onHub(hub), approved, m.branch);
    out = { files: files.length, conflicts: [], commit: short(approved), into, pr: await pr.request(hub, { branch: m.branch, into, title: pr.forGitHub(rev.title, w.path), text: `${pr.AUTOMATED}\n\n${pr.forGitHub(rev.text, w.path)}` }) };
  }
  write(w.id, key, { ...m, pr: approved, at: Date.now() });
  await closeCopy(w, key).catch(() => {}); // a program may still have it open: tidy() comes back for it
  return out;
});
/** Reads, and changes, what is known of the talk on the card's pull request. */
export const talked = (ws: string, key: string, change?: (t: Talk) => Talk): Promise<Talk> => inTurn(ws, async () => {
  const m = read(ws, key); if (!m) throw new Error("the card's branch is not known on this device any more");
  let t: Talk = { heard: [], offered: [], answered: [], ...m.talk, ...(m.from ? { from: m.from } : {}) };
  if (change) { t = change(t); const { from: _, ...talk } = t; write(ws, key, { ...m, talk }); }
  return t;
});
/** The pull request is merged: tidy() may take the branch, also where GitHub made one commit of it. */
export const settled = (ws: string, key: string) => inTurn(ws, async () => { const m = read(ws, key); if (m?.pr && !m.settled) write(ws, key, { ...m, settled: true }); });
/**
 * Keeps the branch of an open pull request in step with GitHub, while nobody works on it: what was pushed or taken over there comes here; newer changes
 * of the branch it is for are merged in when GitHub asks for that. Where they clash, the next worker gets both with the conflicts marked. Never forced.
 */
export const follow = (w: Workspace, key: string, hub: pr.Hub, p: { head: string; into: string; behind: boolean; clash: boolean }): Promise<{ conflicts?: string[]; why?: string }> => inTurn(w.id, async () => {
  let m = read(w.id, key);
  if (!m?.pr || m.over || existsSync(placeOf(w.id, key)) || lock.active(lockOf(key))) return {};
  const moved = OID.test(p.head) && p.head !== m.pr;
  if (!moved && !p.behind && !p.clash) return {};
  const into = m.from ?? p.into, tip = await commitOf(w.path, ref(m.branch)) ?? m.tip;
  if (await here(w.path) === m.branch) return { why: `${w.name} is on the branch ${m.branch}` };
  const put = async (id: string, onto: string) => {
    await runGit(w.path, ["update-ref", ref(m!.branch), id]);
    m = { ...m!, tip: id, pr: id, base: await one(w.path, ["merge-base", id, onto]) ?? m!.base, at: Date.now() }; write(w.id, key, m);
  };
  if (moved) {
    if (tip !== m.pr) return { why: `${m.branch} has commits on GitHub that are not here, and others here` };
    const got = await pr.fetchBase(w.path, hub, m.branch);
    if (!(await within(w.path, m.pr, got))) return { why: `${m.branch} was rewritten on GitHub` };
    await put(got, await pr.fetchBase(w.path, hub, into));
  }
  if (!p.behind && !p.clash) return {};
  const onto = await pr.fetchBase(w.path, hub, into), r = await merge(w.path, m.pr!, onto);
  if (r.clash.length) { write(w.id, key, { ...m, clash: r.clash, to: onto, at: Date.now() }); return { conflicts: r.clash }; }
  if (tip !== m.pr && !moved || await within(w.path, onto, m.pr!)) return {};
  const id = await commit(w.path, r.tree, [m.pr!, onto], `Merge ${into} into ${m.branch}`);
  await pr.push(w.path, pr.onHub(hub), id, m.branch); await put(id, onto);
  return {};
});
/** Only the folder goes; all that is in it is on the branch. */
async function closeCopy(w: Workspace, key: string) {
  const m = read(w.id, key), path = placeOf(w.id, key);
  if (!m || !existsSync(path)) return;
  write(w.id, key, { ...await save(path, m, (await snapshot(path)).tree), at: m.at });
  await wipe(w, path);
}
/** What is left of a card with a pull request: its branch goes once it is merged, or after a month, as GitHub has it. Not when it has more than that. */
async function afterPull(w: Workspace, key: string, now: number): Promise<boolean> {
  await closeCopy(w, key);
  const m = read(w.id, key)!, tip = await commitOf(w.path, ref(m.branch));
  if (tip && (m.stays || tip !== m.pr || !m.settled && now - m.at < IDLE && !(await within(w.path, tip, m.from && await commitOf(w.path, ref(m.from)) || "HEAD")))) return false;
  if (tip) await runGit(w.path, ["update-ref", "-d", ref(m.branch), tip]);
  rmSync(placeOf(w.id, key) + ".json", { force: true });
  return true;
}
/** The folder, then the branch, unless it has something that is nowhere else. Gives the name of a branch that stays. */
async function gone(w: Workspace | undefined, key: string, ws = w!.id): Promise<string | undefined> {
  const m = read(ws, key), path = placeOf(ws, key);
  if (!m) return;
  let tip = m.tip;
  if (existsSync(path) && w && m.branch) { tip = (await save(path, m, (await snapshot(path)).tree)).tip; write(ws, key, { ...m, tip }); }
  await wipe(w, path);
  let kept: string | undefined;
  if (w && m.branch && (tip = await commitOf(w.path, ref(m.branch)) ?? "")) {
    if (tip === m.base || await within(w.path, tip, m.from && await commitOf(w.path, ref(m.from)) || "HEAD")) await runGit(w.path, ["update-ref", "-d", ref(m.branch), tip], { allowFail: true });
    else kept = m.branch;
  }
  rmSync(path + ".json", { force: true });
  return kept;
}
/** The card is gone, or ended without a revision. A branch with work on it stays. */
export const drop = (w: Workspace, key: string): Promise<string | undefined> => inTurn(w.id, () => gone(w, key));
/** Copies that could not be deleted at once, and those nobody used for a month (their branch stays, and they are made again if the card goes on). */
export async function tidy(logger: Logger, now = Date.now()) {
  let folders: string[] = [];
  try { folders = readdirSync(home()); } catch { return; }
  for (const ws of folders) for (const f of readdirSync(join(home(), ws)).filter((x) => /^[0-9a-f]{16}\.json$/.test(x))) {
    const key = f.slice(0, 16), m = read(ws, key), path = placeOf(ws, key);
    if (!m || !m.over && !m.pr && (now - m.at < IDLE || !existsSync(path)) || lock.active(lockOf(key))) continue;
    try {
      await inTurn(ws, async () => {
        let w: Workspace | undefined; try { w = get(ws); } catch { if (!m.over) return; /* the workspace was removed from Doroko, the work stays */ }
        if (m.pr && !m.over) { if (w && read(ws, key)?.pr && !lock.active(lockOf(key)) && await afterPull(w, key, now)) logger.info(`the branch of ${ws}/${key} was deleted`); return; }
        if (m.over) { await gone(w, key, ws); logger.info(`the copy ${ws}/${key} was deleted`); return; }
        write(ws, key, { ...await save(path, m, (await snapshot(path)).tree), at: m.at });
        await wipe(w, path);
        logger.info(`the copy ${ws}/${key} was deleted`);
      });
    } catch (e) { logger.warn(`the copy ${ws}/${key} stays for now: ${(e as Error).message}`); }
  }
}
