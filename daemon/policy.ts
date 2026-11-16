import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { configDir } from "./paths.ts";

/**
 * Local security policy. The server can only ever touch folders that pass these checks.
 * Extra allowed roots can ONLY be added by editing policy.json on the device itself.
 */
const ci = platform() === "win32" || platform() === "darwin";
const norm = (p: string) => (ci ? p.toLowerCase() : p);

export function isInside(parent: string, child: string): boolean {
  const rel = relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };

export function allowedRoots(): string[] {
  const roots = [real(homedir())];
  try {
    const j = JSON.parse(readFileSync(join(configDir(), "policy.json"), "utf8"));
    if (Array.isArray(j.allowedRoots)) for (const r of j.allowedRoots) if (typeof r === "string" && isAbsolute(r)) roots.push(real(r));
  } catch {}
  return roots;
}

/** Agent sessions are OFF unless the device owner enables them in policy.json: {"agents":{"enabled":true,"trustRepoConfig":false}} */
export function agentPolicy(): { enabled: boolean; trustRepoConfig: boolean } {
  try {
    const a = JSON.parse(readFileSync(join(configDir(), "policy.json"), "utf8")).agents;
    return { enabled: a?.enabled === true, trustRepoConfig: a?.trustRepoConfig === true };
  } catch { return { enabled: false, trustRepoConfig: false }; }
}

/** Updates: `allowRemote` (default true) lets the dashboard/server trigger a daemon update; `auto` (default false) updates by itself. */
export function updatePolicy(): { allowRemote: boolean; auto: boolean } {
  try {
    const u = JSON.parse(readFileSync(join(configDir(), "policy.json"), "utf8")).updates;
    return { allowRemote: u?.allowRemote !== false, auto: u?.auto === true };
  } catch { return { allowRemote: true, auto: false }; }
}

/** Directories that hold credentials / system state: never browsable, never usable as workspaces. */
export function denyDirs(): string[] {
  const h = real(homedir());
  const d = [".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config/gcloud", ".config/gh", ".password-store",
    ".claude", ".codex", ".opencode", ".config/opencode", ".local/share/opencode", ".npm", ".cargo/registry", ".doroko", ".config/doroko"];
  const out = d.map((x) => join(h, ...x.split("/")));
  if (platform() === "win32") out.push(join(h, "AppData"), join(h, "NTUSER.DAT"));
  if (platform() === "darwin") out.push(join(h, "Library"));
  out.push(real(configDir()));
  return out;
}

export const inDeny = (p: string) => denyDirs().some((d) => isInside(d, p));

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

export { existsSync, sep };
