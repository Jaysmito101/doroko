import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { listDrives } from "./drives.ts";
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

/** Resolve a workspace by exact id or exact case-insensitive name, re-validating policy. */
export function resolveWorkspace(idOrName: string): Workspace {
  const all = load();
  const q = idOrName.trim();
  if (!q) throw new Error("specify a workspace id or name");
  const byId = all.find((x) => x.id === q);
  if (byId) return { ...byId, path: checkWorkspaceDir(byId.path) };
  const matches = all.filter((x) => x.name.toLowerCase() === q.toLowerCase());
  if (matches.length > 1) throw new Error(`more than one workspace is named "${q}"; pass its workspace id from devices.list`);
  if (matches.length === 1) return { ...matches[0]!, path: checkWorkspaceDir(matches[0]!.path) };
  throw new Error(`unknown workspace "${q}"`);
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

/** A starting point in the folder browser. `available:false` entries are shown but cannot be opened (policy). */
export type Place = { name: string; path: string; kind: "home" | "folder" | "root" | "drive"; available: boolean; hint?: string; detail?: string };

const QUICK = ["Desktop", "Documents", "Downloads", "Projects", "projects", "projs", "Code", "code", "dev", "Dev", "src", "repos", "work", "Work", "workspace", "git", "Doroko"];
const DRIVE_KIND: Record<string, string> = { fixed: "Local disk", removable: "Removable", network: "Network drive", optical: "Optical drive", unknown: "Drive" };

function places(): Place[] {
  const roots = allowedRoots();
  const out: Place[] = [];
  const home = roots[0]!;
  out.push({ name: "Home", path: home, kind: "home", available: true, detail: home });
  for (const q of QUICK) {
    const full = join(home, q);
    try { if (statSync(full).isDirectory() && !inDeny(full)) out.push({ name: q, path: full, kind: "folder", available: true }); } catch {}
  }
  const driveByPath = new Map(listDrives().map((d) => [norm(d.path), d]));
  for (const r of roots.slice(1)) { // extra roots the device owner allowed in policy.json
    const d = driveByPath.get(norm(r));
    out.push({ name: d ? r.slice(0, 2) : basename(r) || r, path: r, kind: d ? "drive" : "root", available: true, detail: d ? DRIVE_KIND[d.kind] : r });
  }
  for (const d of listDrives()) {
    if (roots.slice(1).some((r) => norm(r) === norm(d.path))) continue; // already listed above
    const inside = roots.some((r) => isInside(r, d.path)); // e.g. home lives on this drive
    out.push({
      name: d.path.slice(0, 2), path: d.path, kind: "drive", available: inside, detail: DRIVE_KIND[d.kind],
      hint: inside ? undefined : `Not accessible yet. On this device run: doroko allow ${d.path}  (or a folder on it)`,
    });
  }
  return out;
}

/** Directory-only browser, limited to allowed roots and never entering protected locations. */
export function browse(p: string, hidden = false) {
  const roots = allowedRoots();
  if (p === "") return { path: "", places: places(), parent: null, crumbs: [], dirs: [], truncated: false, canSelect: false, isGit: false };

  let real: string;
  try { real = realpathSync(resolve(p)); } catch { throw new Error("no such folder"); }
  const root = roots.find((r) => isInside(r, real));
  if (!root || inDeny(real)) throw new Error("not allowed");
  const dirs: { name: string; path: string; isGit: boolean }[] = [];
  let truncated = false;
  for (const e of readdirSync(real, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    if (!hidden && e.name.startsWith(".")) continue;
    const full = join(real, e.name);
    if (inDeny(full)) continue;
    if (dirs.length >= 1000) { truncated = true; break; }
    dirs.push({ name: e.name, path: full, isGit: existsSync(join(full, ".git")) });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));

  // breadcrumbs from the allowed root down to here
  const crumbs: { name: string; path: string }[] = [{ name: roots[0] === root ? "Home" : (basename(root) || root), path: root }];
  const rest = relative(root, real).split(sep).filter(Boolean);
  let acc = root;
  for (const seg of rest) { acc = join(acc, seg); crumbs.push({ name: seg, path: acc }); }

  let canSelect = true;
  try { checkWorkspaceDir(real); } catch { canSelect = false; }
  const atRoot = norm(root) === norm(real);
  return { path: real, parent: atRoot ? null : dirname(real), crumbs, dirs, truncated, canSelect, isGit: existsSync(join(real, ".git")) };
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
