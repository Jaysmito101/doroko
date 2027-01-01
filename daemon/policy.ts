import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { configDir } from "./paths.ts";

/**
 * Local policy for direct dashboard filesystem and git operations. Agent CLI processes use the provider's full-access mode.
 * Extra allowed roots (and every other setting) can ONLY be changed on the device itself, with the `doroko` CLI.
 */
const ci = platform() === "win32" || platform() === "darwin";
const norm = (p: string) => (ci ? p.toLowerCase() : p);

export function isInside(parent: string, child: string): boolean {
  const rel = relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };

/**
 * policy.json is the device owner's local configuration (edited with the `doroko` CLI). It is read through one small cache:
 * a stat() per call detects changes (so edits apply immediately, no restart) and a 500ms TTL bounds staleness regardless.
 */
type PolicyFile = Record<string, any>;
let cache: { sig: string; at: number; data: PolicyFile; error?: string; deny?: string[] } | null = null;
function policyFile(): PolicyFile {
  const f = join(configDir(), "policy.json");
  let sig = "none";
  try { const st = statSync(f); sig = `${f}:${st.mtimeMs}:${st.size}`; } catch {}
  const now = Date.now();
  if (cache && cache.sig === sig && now - cache.at < 500) return cache.data;
  let data: PolicyFile = {}, error: string | undefined;
  if (sig !== "none") {
    try {
      // Windows PowerShell saves UTF-8 files with a byte-order mark, which JSON.parse rejects: that would silently turn EVERY setting back to its default
      const j = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
      if (j && typeof j === "object" && !Array.isArray(j)) data = j; else error = "it is not a JSON object";
    } catch (e) { error = e instanceof Error ? e.message.slice(0, 120) : "it is not valid JSON"; }
  }
  cache = { sig, at: now, data, ...(error ? { error } : {}) };
  return data;
}

/** Where the policy is read from and in what state: shown in refusals and by `doroko doctor`, so a setting that "does nothing" can be traced. */
export function policyStatus(): { file: string; exists: boolean; error?: string } {
  const file = join(configDir(), "policy.json");
  policyFile();
  return { file, exists: cache?.sig !== "none", ...(cache?.error ? { error: cache.error } : {}) };
}
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function allowedRoots(): string[] {
  return [real(homedir()), ...strings(policyFile().allowedRoots).filter((r) => isAbsolute(r)).map(real)];
}

/** Agent sessions are OFF unless the device owner enables them (`doroko agents on`). */
export function agentPolicy(): { enabled: boolean; /** At once; 0: no limit. */ max: number; /** An agent hears how its limits stand each time another this many percent are used; 0: never. */ usageEvery: number; remoteShell: boolean; remoteMessages: boolean; remoteFiles: boolean } {
  const a = policyFile().agents;
  const max = Number.isInteger(a?.max) && a.max >= 1 ? a.max : 0; // agents running at once; 0: as many as there are
  const usageEvery = Number.isInteger(a?.usageEvery) && a.usageEvery >= 0 && a.usageEvery <= 50 ? a.usageEvery : 10;
  // remoteShell / remoteMessages: agents on the owner's OTHER devices may run (approved) commands here / send (approved) messages to agents here, each over the end-to-end encrypted channel. Separate, both off by default.
  // remoteFiles: agents on the owner's OTHER devices may send (approved) files into a workspace here. Off by default.
  return { enabled: a?.enabled === true, max, usageEvery, remoteShell: a?.remoteShell === true, remoteMessages: a?.remoteMessages === true, remoteFiles: a?.remoteFiles === true };
}

/**
 * The remote browser (a headless browser on this device shown in the dashboard) is OFF unless the owner turns it on here (`doroko browser on`).
 * It can reach anything this device can (its own loopback services and its network), which is the point of it: so it is the owner's switch.
 */
export function browserPolicy(): { enabled: boolean } {
  return { enabled: policyFile().browser?.enabled === true };
}

/**
 * Ports on THIS device (loopback only) that the owner's other devices may reach through a tunnel (`doroko expose <port>`). Nothing is exposed by default,
 * and a tunnel can only ever reach 127.0.0.1 / ::1 on an exposed port: never another host and never a port that was not listed.
 */
export function tunnelPolicy(): { ports: number[] } {
  const t = policyFile().tunnels;
  const list = Array.isArray(t?.expose) ? t.expose : [];
  return { ports: [...new Set<number>(list.filter((p: unknown): p is number => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535))].sort((a, b) => a - b) };
}

/** The dashboard's remote shell (a terminal on this device) is ON unless the device owner turns it off (`doroko terminal off`). */
export function terminalPolicy(): { enabled: boolean } {
  return { enabled: policyFile().terminal?.enabled !== false };
}

/** Direct file editing/creation/deletion from the Files IDE is OFF unless the device owner enables it (`doroko files write on`). */
export function filesPolicy(): { write: boolean } {
  const f = policyFile().files;
  return { write: f?.write === true };
}

/** Where this device serves the web app to browsers on itself (daemon/localsite.ts). Below the ports systems hand out by themselves. */
export const SITE_PORT = 27470;
/** OFF unless the device owner turns it on (`doroko web`). */
export function sitePolicy(): { enabled: boolean; port: number } {
  const w = policyFile().web, port = w?.port;
  return { enabled: w?.enabled === true, port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : SITE_PORT };
}

/** Code editors on this computer may connect once approved (daemon/editor.ts). OFF unless the device owner turns it on (`doroko vscode`). */
export const editorPolicy = (): { enabled: boolean } => ({ enabled: policyFile().editor?.enabled === true });

/** A trusted browser may save an encrypted backup of this device (daemon/backup.ts), unless the owner turned that off here. */
export const backupPolicy = (): { remote: boolean } => ({ remote: policyFile().backup?.remote !== false });

/** Desktop capture is local-owner opt-in, and is disabled by default. */
/** Screen sharing (`desktop.enabled`) and, separately, mouse/keyboard control (`desktop.control`): both off unless the owner turns them on here. */
export function remoteDesktopPolicy(): { enabled: boolean; control: boolean } {
  const d = policyFile().desktop;
  return { enabled: d?.enabled === true, control: d?.enabled === true && d?.control === true };
}

/** Remote initiation can be disabled. All updates require both signatures. */
export function updatePolicy(): { allowRemote: boolean } {
  return { allowRemote: policyFile().updates?.allowRemote !== false };
}

/**
 * Whole-device switches: `readOnly` (default off) makes the dashboard unable to change anything on this machine;
 * `gitNetwork` (default on) lets it trigger fetch/pull/push/clone and network-backed submodule actions.
 */
export function ownerPolicy(): { readOnly: boolean; gitNetwork: boolean } {
  const j = policyFile();
  return { readOnly: j.readOnly === true, gitNetwork: j.gitNetwork !== false };
}

/** Folders that hold credentials / system state, plus any the owner protected (`doroko deny`): never browsable, never workspaces. */
export function denyDirs(): string[] {
  policyFile(); // refresh the cache first
  if (cache?.deny) return cache.deny;
  const h = real(homedir());
  const d = [".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config/gcloud", ".config/gh", ".password-store",
    ".claude", ".codex", ".opencode", ".config/opencode", ".local/share/opencode", ".gemini", ".antigravity", ".antigravity-ide",
    ".npm", ".cargo/registry", ".doroko", ".config/doroko"];
  const out = d.map((x) => join(h, ...x.split("/")));
  if (platform() === "win32") out.push(join(h, "AppData"), join(h, "NTUSER.DAT"));
  if (platform() === "darwin") out.push(join(h, "Library"));
  out.push(real(configDir()));
  for (const x of strings(policyFile().deniedPaths)) if (isAbsolute(x)) out.push(real(x));
  if (cache) cache.deny = out;
  return out;
}

/** Doroko's own copies of projects (cardtrees.ts) lie in its folder, but are project files. Only what is in one of them; what the owner denied stays denied. */
function inCopy(p: string): boolean {
  const own = real(configDir()), at = relative(join(own, "card-worktrees"), p).split(sep);
  if (!isInside(join(own, "card-worktrees"), p) || !/^[A-Za-z0-9_-]{1,32}$/.test(at[0] ?? "") || !/^[0-9a-f]{16}$/.test(at[1] ?? "")) return false;
  return !strings(policyFile().deniedPaths).some((x) => isAbsolute(x) && isInside(real(x), p));
}
export const inDeny = (p: string) => denyDirs().some((d) => isInside(d, p)) && !inCopy(p);

/** File names the server may never read, even inside a workspace. */
const SECRET_NAMES = [
  /^\.env(\..*)?$/i, /\.(pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg)$/i, /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^(\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials|credentials\.json|secrets?\.(json|ya?ml|toml))$/i,
];
const SECRET_OK = /^\.env\.(example|sample|template)$/i;
export const isSecretName = (name: string) => !SECRET_OK.test(name) && SECRET_NAMES.some((r) => r.test(name));

/** Git pathspecs that exclude secret files from diffs. */
export const DIFF_EXCLUDES = [
  ":(exclude,glob)**/.env", ":(exclude,glob)**/.env.*", ":(exclude,glob)**/*.pem", ":(exclude,glob)**/*.key",
  ":(exclude,glob)**/*.p12", ":(exclude,glob)**/*.pfx", ":(exclude,glob)**/*.kdbx", ":(exclude,glob)**/id_rsa",
  ":(exclude,glob)**/id_ed25519", ":(exclude,glob)**/id_ecdsa", ":(exclude,glob)**/.npmrc", ":(exclude,glob)**/.netrc",
  ":(exclude,glob)**/.git-credentials", ":(exclude,glob)**/credentials", ":(exclude,glob)**/credentials.json",
];

/** Validates a directory the user wants to expose as a workspace. Returns the real path. */
export function checkWorkspaceDir(p: string): string {
  if (!isAbsolute(p)) throw new Error("path must be absolute");
  let r: string;
  try { r = realpathSync(p); } catch { throw new Error("folder does not exist"); }
  if (!statSync(r).isDirectory()) throw new Error("not a directory");
  const roots = allowedRoots();
  if (!roots.some((root) => isInside(root, r))) throw new Error("outside allowed roots (edit policy.json on the device to add one)");
  if (roots.some((root) => norm(root) === norm(r))) throw new Error("refusing to expose an entire root/home directory");
  if (inDeny(r)) throw new Error("folder is in a protected location");
  return r;
}

/** Resolve a validated relative path inside a workspace root, with symlink-escape protection. */
export function resolveIn(root: string, rel: string, opts: { forRead?: boolean } = {}): string {
  const full = resolve(root, ...rel.split("/").filter(Boolean));
  let r: string;
  try { r = realpathSync(full); } catch { throw new Error("no such file"); }
  if (!isInside(root, r)) throw new Error("path escapes workspace");
  if (inDeny(r)) throw new Error("protected location");
  if (opts.forRead) for (const part of rel.split("/")) if (isSecretName(part)) throw new Error("file is protected (secret)");
  if (opts.forRead && isSecretName(basename(r))) throw new Error("file is protected (secret)");
  return r;
}

/** Resolve a target path for write/mkdir/rename inside a workspace root (target may not exist yet). */
export function resolveWriteTarget(root: string, rel: string): string {
  const parts = rel.split("/").filter(Boolean);
  if (!parts.length) throw new Error("invalid path");
  for (const part of parts) if (isSecretName(part)) throw new Error("file is protected (secret)");
  const realRoot = realpathSync(root);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    if (!existsSync(cur)) {
      const parentReal = realpathSync(dirnamePath(cur));
      if (!isInside(realRoot, parentReal)) throw new Error("path escapes workspace");
      if (inDeny(parentReal)) throw new Error("protected location");
      return resolve(realRoot, ...parts);
    }
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink()) throw new Error("refusing to write through symlink");
    const r = realpathSync(cur);
    if (!isInside(realRoot, r)) throw new Error("path escapes workspace");
    if (inDeny(r)) throw new Error("protected location");
  }
  if (isSecretName(basename(cur))) throw new Error("file is protected (secret)");
  return realpathSync(cur);
}

function dirnamePath(p: string): string {
  return resolve(p, "..");
}

export { existsSync, sep };
