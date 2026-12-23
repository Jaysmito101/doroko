import { lstat, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { exec } from "./git.ts";
import { isSecretName } from "./policy.ts";
import { relPath } from "../shared/rpc.ts";

/**
 * The files a search looks at, for file names and for text alike: what git tracks plus what is new, never what .gitignore leaves out.
 * Git answers for repositories (also for a workspace that is a folder inside one, and for repositories inside the workspace); any other
 * folder is walked here, honouring the .gitignore files in it. Nothing in this file blocks the daemon for long: it waits on git and the
 * disk, and hands over between slices of work.
 */

/** Never useful in a search, and huge: left out of new files even where no .gitignore says so. (Files git tracks are always searched.) */
const JUNK = ["node_modules", ".next", ".venv", "venv", "__pycache__", ".cache"];
/** A folder without git has nothing that says what is generated, so the usual output folders are skipped too. */
const SKIP_DIRS = new Set([".git", ...JUNK, "dist", "build", "target"]);
const MAX_FILES = 300_000;
const MAX_LIST_BYTES = 48 * 1024 * 1024;
const MAX_REPOS = 200;
const MAX_DEPTH = 24;
const GIT_TIMEOUT = 20_000;
const WALK_MS = 8_000;

/** Call often inside long work: gives the rest of the daemon (terminals, device connections) a turn after every 10 ms of it. */
export function breather(ms = 10) {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < ms) return;
    await new Promise<void>((r) => setImmediate(r));
    since = performance.now();
  };
}

// ---------------- .gitignore, for folders that are not in a repository ----------------
type Rule = { re: RegExp; not: boolean; dirOnly: boolean };
type Scope = { base: string; rules: Rule[]; up: Scope | null };

export function parseIgnore(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/).slice(0, 2_000)) {
    let l = raw.replace(/(?<!\\) +$/, "");
    if (!l || l.startsWith("#") || l.length > 300) continue;
    const not = l.startsWith("!");
    if (not) l = l.slice(1);
    const dirOnly = l.endsWith("/");
    if (dirOnly) l = l.slice(0, -1);
    const anchored = l.includes("/");
    if (l.startsWith("/")) l = l.slice(1);
    if (!l || (l.match(/\*+/g)?.length ?? 0) > 6) continue; // many wildcards can make a match take forever
    let body = "";
    for (let i = 0; i < l.length; i++) {
      const c = l[i]!;
      if (c === "*") {
        let n = 1;
        while (l[i + 1] === "*") { n++; i++; }
        const start = i - n < 0 || l[i - n] === "/";
        if (n > 1 && start && l[i + 1] === "/") { body += "(?:.*/)?"; i++; }
        else body += n > 1 && start && i === l.length - 1 ? ".*" : "[^/]*";
      } else if (c === "?") body += "[^/]";
      else if (c === "[") {
        const end = l.indexOf("]", i + 2);
        if (end < 0) { body += "\\["; continue; }
        body += "[" + l.slice(i + 1, end).replace(/^!/, "^").replace(/[[\]\\]/g, "\\$&") + "]";
        i = end;
      } else {
        const lit = c === "\\" && i + 1 < l.length ? l[++i]! : c;
        body += lit.replace(/[.+^${}()|[\]\\*?]/g, "\\$&");
      }
    }
    try { rules.push({ re: new RegExp(`${anchored ? "^" : "(?:^|/)"}${body}$`), not, dirOnly }); } catch { /* not a pattern */ }
  }
  return rules;
}

/** The last rule that matches decides, and a deeper .gitignore outranks the ones above it. */
function ignored(rel: string, dir: boolean, scope: Scope | null): boolean {
  for (let s = scope; s; s = s.up) {
    const p = s.base ? rel.slice(s.base.length + 1) : rel;
    for (let i = s.rules.length - 1; i >= 0; i--) {
      const r = s.rules[i]!;
      if ((dir || !r.dirOnly) && r.re.test(p)) return !r.not;
    }
  }
  return false;
}

/** Walk a folder that is not a repository. Repositories found inside are reported in `repos`, not entered. Symlinks are never followed. */
async function walk(root: string) {
  const files: string[] = [], repos: string[] = [];
  const until = Date.now() + WALK_MS;
  let capped = false;
  const pause = breather();
  const queue: { rel: string; depth: number; scope: Scope | null }[] = [{ rel: "", depth: 0, scope: null }];
  for (let at = 0; at < queue.length;) {
    if (files.length >= MAX_FILES || Date.now() > until) { capped = true; break; }
    const group = queue.slice(at, at + 16);
    at += group.length; // not 16: the queue grows meanwhile
    const read = await Promise.all(group.map(async (d) => {
      const dir = join(root, d.rel);
      const ents = await readdir(dir, { withFileTypes: true }).catch(() => []);
      let text = "";
      if (ents.some((e) => e.name === ".gitignore" && e.isFile())) {
        const f = join(dir, ".gitignore");
        try { if ((await lstat(f)).size <= 256 * 1024) text = await readFile(f, "utf8"); } catch { /* unreadable: no rules */ }
      }
      return { ents, text };
    }));
    for (const [i, d] of group.entries()) {
      const { ents, text } = read[i]!;
      if (d.rel && ents.some((e) => e.name === ".git")) { repos.push(d.rel); continue; }
      const rules = text ? parseIgnore(text) : [];
      const scope = rules.length ? { base: d.rel, rules, up: d.scope } : d.scope;
      for (const e of ents) {
        await pause();
        if (e.isSymbolicLink()) continue;
        const rel = d.rel ? `${d.rel}/${e.name}` : e.name, dir = e.isDirectory();
        if (dir && SKIP_DIRS.has(e.name)) continue;
        if (ignored(rel, dir, scope)) continue;
        if (!dir) { if (e.isFile()) files.push(rel); }
        else if (d.depth < MAX_DEPTH) queue.push({ rel, depth: d.depth + 1, scope });
        else capped = true;
      }
    }
  }
  return { files, repos, capped };
}

// ---------------- git ----------------
/** What git lists for a folder in a repository, or null when git cannot say (not a repository, no git, too slow). */
async function gitList(dir: string): Promise<{ files: string[]; repos: string[]; capped: boolean } | null> {
  try {
    if (!existsSync(join(dir, ".git"))) {
      // Inside someone else's repository that ignores this very folder, git would call everything in it ignored.
      const own = await exec(dir, ["check-ignore", "-q", "."], { allowFail: true, timeout: GIT_TIMEOUT });
      if (own.code !== 1) return null; // 0: ignored, 128: not in a repository
    }
    const r = await exec(dir, ["ls-files", "-co", "--exclude-standard", ...JUNK.flatMap((j) => ["-x", j + "/"]), "-z"], { allowFail: true, timeout: GIT_TIMEOUT, maxOut: MAX_LIST_BYTES });
    if (r.code !== 0) return null;
    const files: string[] = [], repos: string[] = [];
    const pause = breather();
    const all = r.text.split("\0");
    all.pop(); // after the last NUL: nothing, or half a name when the list was cut
    let subs: Set<string> | null = null;
    if (existsSync(join(dir, ".gitmodules"))) {
      const text = await readFile(join(dir, ".gitmodules"), "utf8").catch(() => "");
      subs = new Set([...text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((m) => m[1]!));
    }
    for (const p of all) {
      await pause();
      if (!p || p.startsWith("../") || p.startsWith("/")) continue;
      if (p.endsWith("/")) repos.push(p.slice(0, -1)); // a repository inside this one: git names it but does not look inside
      else if (subs?.has(p)) repos.push(p);
      else files.push(p);
    }
    return { files, repos, capped: r.truncated };
  } catch { return null; }
}

export type FileList = { files: string[]; capped: boolean };

async function build(root: string): Promise<FileList> {
  const first = (await gitList(root)) ?? (await walk(root));
  let capped = first.capped;
  const found = new Set<string>();
  const secret = new Map<string, boolean>(); // folder names repeat a lot
  const pause = breather();
  const hidden = (p: string) => {
    const parts = p.split("/"), name = parts.pop()!;
    for (const d of parts) {
      let s = secret.get(d);
      if (s === undefined) secret.set(d, s = d === ".git" || isSecretName(d));
      if (s) return true;
    }
    return name === ".git" || isSecretName(name);
  };
  const add = async (base: string, files: string[]) => {
    for (const f of files) {
      await pause();
      if (found.size >= MAX_FILES) { capped = true; return; }
      const p = base ? `${base}/${f}` : f;
      if (!hidden(p) && relPath(p)) found.add(p); // a name no request could ask for (a backslash, a control character) is no use as a result
    }
  };
  await add("", first.files);
  const queue = [...first.repos];
  for (let at = 0; at < queue.length;) {
    if (at >= MAX_REPOS || found.size >= MAX_FILES) { capped = true; break; }
    const group = queue.slice(at, at + 6);
    at += group.length;
    const lists = await Promise.all(group.map(async (rel) => {
      const dir = join(root, rel);
      // Only a real folder with its own repository: never through a link, and not a submodule that was not checked out.
      if (hidden(rel) || !existsSync(join(dir, ".git")) || !(await lstat(dir).then((s) => s.isDirectory(), () => false))) return null;
      return gitList(dir);
    }));
    for (const [i, l] of lists.entries()) {
      if (!l) continue;
      capped ||= l.capped;
      await add(group[i]!, l.files);
      for (const r of l.repos) queue.push(`${group[i]}/${r}`);
    }
  }
  await pause();
  // One fixed order, so a later page starts exactly where the one before it stopped.
  return { files: [...found].sort(), capped };
}

// ---------------- reuse ----------------
type Kept = { at: number; took: number; p: Promise<FileList> };
const lists = new Map<string, Kept>();
/** A later page may use a list this old: it continues the same search. */
const PAGE_REUSE_MS = 60_000;
const MAX_KEPT = 4;
let sweep: ReturnType<typeof setTimeout> | undefined;

/** Files were changed through Doroko: the next search lists them again. */
export function forgetFileList() { lists.clear(); }

/** `later`: a following page. `fresh`: list again unless that just happened. */
export function listFiles(root: string, { later = false, fresh = false } = {}): Promise<FileList> {
  const hit = lists.get(root);
  if (hit) {
    const age = Date.now() - hit.at, running = hit.at === 0;
    // Typing asks again every few hundred ms; the longer a listing takes, the longer it is reused.
    const max = later ? PAGE_REUSE_MS : fresh ? hit.took * 5 : Math.max(2_000, Math.min(30_000, hit.took * 5));
    if (running || age <= max) return hit.p;
  }
  const started = Date.now();
  const run: Kept = { at: 0, took: 0, p: build(root) };
  lists.delete(root);
  lists.set(root, run);
  if (lists.size > MAX_KEPT) lists.delete(lists.keys().next().value!);
  run.p.then(() => { run.at = Date.now(); run.took = run.at - started; }, () => { if (lists.get(root) === run) lists.delete(root); });
  clearTimeout(sweep);
  sweep = setTimeout(() => lists.clear(), 2 * PAGE_REUSE_MS); // a big list is not kept in memory for nothing
  (sweep as { unref?: () => void }).unref?.();
  return run.p;
}
