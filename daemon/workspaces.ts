import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { configDir } from "./paths.ts";
import { allowedRoots, checkWorkspaceDir, inDeny, isInside } from "./policy.ts";
import { auditRepo, isRepoRoot, runGit } from "./git.ts";

export type Workspace = { id: string; name: string; path: string };
const file = () => join(configDir(), "workspaces.json");

export function load(): Workspace[] {
  try {
    const j = JSON.parse(readFileSync(file(), "utf8"));
    return Array.isArray(j) ? j.filter((w) => w && typeof w.id === "string" && typeof w.path === "string") : [];
  } catch { return []; }
}
function save(list: Workspace[]) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(file(), JSON.stringify(list), { mode: 0o600 });
  try { chmodSync(file(), 0o600); } catch {}
}

/** Resolve a workspace id to its root, re-validating the policy every time (policy may have changed). */
export function get(id: string): Workspace {
  const w = load().find((x) => x.id === id);
  if (!w) throw new Error("unknown workspace");
  const r = checkWorkspaceDir(w.path);
  return { ...w, path: r };
}

export async function list() {
  return Promise.all(load().map(async (w) => {
    let isGit = false;
    try { isGit = await isRepoRoot(w.path); } catch {}
    return { id: w.id, name: w.name, path: w.path, isGit };
  })).then((ready) => [...ready, ...[...pendingClones.values()]]);
}

export async function add(p: string): Promise<Workspace> {
  const r = checkWorkspaceDir(p);
  const cur = load();
  if (cur.some((w) => w.path === r)) throw new Error("already added");
  if (await isRepoRoot(r)) await auditRepo(r); // refuse repos whose local config could execute commands
  const w = { id: randomBytes(9).toString("base64url"), name: basename(r) || r, path: r };
  save([...cur, w]);
  return w;
}

export function remove(id: string) { save(load().filter((w) => w.id !== id)); }

/** Directory-only browser, limited to allowed roots and never entering protected locations. */
export function browse(p: string) {
  const roots = allowedRoots();
  const target = p === "" ? roots[0]! : resolve(p);
  let real: string;
  try { real = realpathSync(target); } catch { throw new Error("no such folder"); }
  if (!roots.some((r) => isInside(r, real)) || inDeny(real)) throw new Error("not allowed");
  const dirs: { name: string; path: string; isGit: boolean }[] = [];
  for (const e of readdirSync(real, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    if (e.name.startsWith(".") && e.name !== ".config") continue;
    const full = join(real, e.name);
    if (inDeny(full)) continue;
    dirs.push({ name: e.name, path: full, isGit: existsSync(join(full, ".git")) });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  const parent = dirname(real);
  return { path: real, parent: roots.some((r) => norm(r) === norm(real)) || !roots.some((r) => isInside(r, parent)) ? null : parent, dirs: dirs.slice(0, 500) };
}
const norm = (s: string) => (process.platform === "win32" || process.platform === "darwin" ? s.toLowerCase() : s);

// ----- clone (runs in the background; the RPC returns immediately) -----
const pendingClones = new Map<string, { id: string; name: string; path: string; isGit: boolean; state: string }>();

export function clone(url: string, log: (m: string) => void) {
  const last = url.split("/").filter(Boolean).pop()!.replace(/\.git$/, "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "repo";
  const base = join(homedir(), "Doroko", "repos");
  const dest = join(base, last);
  if (existsSync(dest)) throw new Error(`destination already exists: ${dest}`);
  mkdirSync(base, { recursive: true });
  const id = randomBytes(9).toString("base64url");
  pendingClones.set(id, { id, name: last, path: dest, isGit: true, state: "cloning" });
  log(`clone started: ${url} -> ${dest}`);
  runGit(base, ["clone", "--", url, dest], { timeout: 600_000, network: true, noRepo: true })
    .then(async () => { await add(dest); pendingClones.delete(id); log(`clone finished: ${last}`); })
    .catch((e) => { pendingClones.set(id, { ...pendingClones.get(id)!, state: "error: " + String(e.message).slice(0, 200) }); log(`clone failed: ${e.message}`); });
  return { id, name: last, state: "cloning" };
}
