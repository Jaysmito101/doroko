import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { configDir } from "./paths.ts";
import { agentPolicy, allowedRoots, inDeny, isInside, updatePolicy } from "./policy.ts";

/**
 * Local policy editing for the device owner (`doroko allow|disallow|agents|updates|policy`).
 * The policy file is what limits what the dashboard/server can ever touch on this machine, so these commands are CLI-only:
 * there is deliberately no RPC that changes policy. The daemon re-reads the file on every request, so edits apply at once.
 */
const file = () => join(configDir(), "policy.json");
const ci = platform() === "win32" || platform() === "darwin";
const same = (a: string, b: string) => (ci ? a.toLowerCase() === b.toLowerCase() : a === b);

export function readPolicy(): Record<string, any> {
  try { const j = JSON.parse(readFileSync(file(), "utf8")); return j && typeof j === "object" && !Array.isArray(j) ? j : {}; } catch { return {}; }
}
function writePolicy(p: Record<string, unknown>) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = file() + ".tmp";
  writeFileSync(tmp, JSON.stringify(p, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file()); // atomic: the daemon never reads a half-written file
  try { chmodSync(file(), 0o600); } catch {}
}
const extraRoots = (p: Record<string, any>): string[] => (Array.isArray(p.allowedRoots) ? p.allowedRoots.filter((x: unknown): x is string => typeof x === "string") : []);

/** Allow the dashboard to browse and add workspaces under `raw`. Returns the stored real path and an optional warning. */
export function allowPath(raw: string): { path: string; warning?: string } {
  const abs = resolve(raw);
  if (!existsSync(abs)) throw new Error(`folder does not exist: ${abs}`);
  if (!statSync(abs).isDirectory()) throw new Error(`not a folder: ${abs}`);
  const real = realpathSync(abs);
  if (inDeny(real)) throw new Error("that is a protected location (credentials or system state) and can never be allowed");
  const covered = allowedRoots().find((r) => isInside(r, real));
  if (covered) throw new Error(same(covered, real) ? "that folder is already allowed" : `already allowed: it is inside ${covered}`);
  const p = readPolicy();
  p.allowedRoots = [...extraRoots(p), real];
  writePolicy(p);
  const isRoot = same(dirname(real), real);
  return { path: real, warning: isRoot ? "that is a whole drive/filesystem: everything on it (except protected credential folders and secret-looking files) becomes browsable from the dashboard. Prefer a specific folder." : undefined };
}

/** Remove a previously allowed folder. The home folder itself is always allowed and cannot be removed. */
export function disallowPath(raw: string): string {
  const abs = resolve(raw);
  let real = abs; try { real = realpathSync(abs); } catch {} // the folder may be gone
  const p = readPolicy();
  const list = extraRoots(p);
  const hit = list.find((r) => same(r, real) || same(r, abs));
  if (!hit) {
    if (same(realpathSync(homedir()), real)) throw new Error("the home folder is always allowed and cannot be removed");
    throw new Error("that folder is not in the extra allowed list (see: doroko allow --list)");
  }
  p.allowedRoots = list.filter((r) => r !== hit);
  writePolicy(p);
  return hit;
}

export function listAllowed(): { home: string; extra: string[] } {
  const roots = allowedRoots();
  return { home: roots[0]!, extra: roots.slice(1) };
}

export function setAgents(o: { enabled?: boolean; trustRepoConfig?: boolean }) {
  const p = readPolicy();
  p.agents = { ...(p.agents && typeof p.agents === "object" ? p.agents : {}), ...(o.enabled !== undefined ? { enabled: o.enabled } : {}), ...(o.trustRepoConfig !== undefined ? { trustRepoConfig: o.trustRepoConfig } : {}) };
  writePolicy(p);
}
export function setUpdates(o: { allowRemote?: boolean; auto?: boolean }) {
  const p = readPolicy();
  p.updates = { ...(p.updates && typeof p.updates === "object" ? p.updates : {}), ...(o.allowRemote !== undefined ? { allowRemote: o.allowRemote } : {}), ...(o.auto !== undefined ? { auto: o.auto } : {}) };
  writePolicy(p);
}

/** Human-readable summary of the effective policy. */
export function describePolicy(): string {
  const { home, extra } = listAllowed();
  const a = agentPolicy(), u = updatePolicy();
  return [
    "Allowed folders (the dashboard can only browse and add workspaces inside these):",
    `  ${home}   (home, always allowed)`,
    ...extra.map((r) => `  ${r}`),
    "",
    `Agent sessions     ${a.enabled ? "ON (read-only)" : "off"}${a.enabled ? `   repo agent-config trusted: ${a.trustRepoConfig ? "yes" : "no"}` : ""}`,
    `Remote updates     ${u.allowRemote ? "allowed (the dashboard can trigger an update)" : "blocked"}`,
    `Automatic updates  ${u.auto ? "on" : "off"}`,
    "",
    `Policy file: ${file()}`,
    "Change it with: doroko allow <folder> | disallow <folder> | agents on|off | updates --remote on|off --auto on|off",
  ].join("\n");
}
