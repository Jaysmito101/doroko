import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { renameRetrying } from "./atomicfile.ts";
import { dirname, join, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { configDir } from "./paths.ts";
import { backupPolicy, editorPolicy, agentPolicy, allowedRoots, browserPolicy, denyDirs, filesPolicy, inDeny, isInside, ownerPolicy, remoteDesktopPolicy, SITE_PORT, sitePolicy, terminalPolicy, tunnelPolicy, updatePolicy } from "./policy.ts";

/**
 * Local policy editing for the device owner (`doroko allow|disallow|agents|desktop|updates|policy`).
 * The policy file controls direct dashboard operations; provider CLIs run with full permissions after sessions are enabled.
 * Policy changes are CLI-only, with no RPC that changes policy. The daemon re-reads the file on every request.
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
  renameRetrying(tmp, file()); // atomic: the daemon never reads a half-written file (retried while it is reading it, on Windows)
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

/** Let this device's owner's other devices reach 127.0.0.1:<port> through a tunnel. Returns the ports now exposed. */
export function exposePort(port: number): number[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`"${port}" is not a port (1-65535)`);
  const p = readPolicy();
  const t = { ...(p.tunnels && typeof p.tunnels === "object" ? p.tunnels : {}) };
  t.expose = [...new Set([...(Array.isArray(t.expose) ? t.expose : []), port])].sort((a: number, b: number) => a - b);
  p.tunnels = t;
  writePolicy(p);
  return t.expose;
}
export function unexposePort(port: number): number[] {
  const p = readPolicy();
  const t = { ...(p.tunnels && typeof p.tunnels === "object" ? p.tunnels : {}) };
  const before: number[] = Array.isArray(t.expose) ? t.expose : [];
  if (!before.includes(port)) throw new Error(`port ${port} is not exposed (see: doroko expose)`);
  t.expose = before.filter((x) => x !== port);
  p.tunnels = t;
  writePolicy(p);
  return t.expose;
}

/** Stop exposing every port. Returns how many were exposed. */
export function clearExposed(): number {
  const p = readPolicy();
  const t = { ...(p.tunnels && typeof p.tunnels === "object" ? p.tunnels : {}) };
  const n = Array.isArray(t.expose) ? t.expose.length : 0;
  t.expose = [];
  p.tunnels = t;
  writePolicy(p);
  return n;
}

export function setAgents(o: { enabled?: boolean }) {
  const p = readPolicy();
  const agents = { ...(p.agents && typeof p.agents === "object" ? p.agents : {}) };
  delete agents.trustRepoConfig;
  if (o.enabled !== undefined) agents.enabled = o.enabled;
  p.agents = agents;
  writePolicy(p);
}
export function setFiles(o: { write?: boolean }) {
  const p = readPolicy();
  const files = { ...(p.files && typeof p.files === "object" ? p.files : {}) };
  if (o.write !== undefined) files.write = o.write;
  p.files = files;
  writePolicy(p);
}

/** Keep a folder out of the dashboard's reach even though it sits inside an allowed folder (e.g. ~/Documents/private). */
export function denyPath(raw: string): string {
  const abs = resolve(raw);
  let real = abs; try { real = realpathSync(abs); } catch {} // may not exist yet: protect the path anyway
  if (same(real, realpathSync(homedir()))) throw new Error("denying the whole home folder would block everything; use `doroko readonly on` or remove the workspaces instead");
  const p = readPolicy();
  const list = strs(p.deniedPaths);
  if (list.some((r) => same(r, real))) throw new Error("that folder is already denied");
  p.deniedPaths = [...list, real];
  writePolicy(p);
  return real;
}
export function undenyPath(raw: string): string {
  const abs = resolve(raw);
  let real = abs; try { real = realpathSync(abs); } catch {}
  const p = readPolicy();
  const list = strs(p.deniedPaths);
  const hit = list.find((r) => same(r, real) || same(r, abs));
  if (!hit) throw new Error("that folder is not in the denied list (see: doroko policy)");
  p.deniedPaths = list.filter((r) => r !== hit);
  writePolicy(p);
  return hit;
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function setOwner(o: { readOnly?: boolean; gitNetwork?: boolean }) {
  const p = readPolicy();
  if (o.readOnly !== undefined) p.readOnly = o.readOnly;
  if (o.gitNetwork !== undefined) p.gitNetwork = o.gitNetwork;
  writePolicy(p);
}

/** Every policy key the daemon understands. `policy set` refuses anything else, so a typo can never silently do nothing. */
export const KEYS: Record<string, { type: "bool" | "paths" | "int"; help: string }> = {
  allowedRoots: { type: "paths", help: "extra folders/drives the dashboard may browse (use: doroko allow / disallow)" },
  deniedPaths: { type: "paths", help: "folders hidden from the dashboard even inside allowed ones (use: doroko deny / undeny)" },
  "agents.enabled": { type: "bool", help: "agent sessions and isolated continuous development (default off)" },
  "agents.remoteShell": { type: "bool", help: "agents on your other devices may run commands here, each approved by you where the agent runs (default off; also needs the remote shell on, and the device not read-only)" },
  "agents.remoteFiles": { type: "bool", help: "agents on your other devices may send files into a workspace here, each approved by you where the agent runs (default off; never on a read-only device; secrets, .git and paths outside the workspace are refused)" },
  "agents.remoteMessages": { type: "bool", help: "agents on your other devices may send messages to agents here, each approved by you where the agent runs (default off; also needs agent sessions on)" },
  "agents.max": { type: "int", help: "how many agents may run at once (1-100, default 0 = no limit)" },
  "agents.usageEvery": { type: "int", help: "agents are told how their plan's limits stand each time another this many percent are used (0-50, default 10; 0 = never)" },
  "browser.enabled": { type: "bool", help: "the dashboard may open a remote browser on this device: a headless browser here that can reach this device's own services and network (default off)" },
  "terminal.enabled": { type: "bool", help: "the dashboard may open a remote shell (terminal) on this device (default on)" },
  "web.enabled": { type: "bool", help: "serve the web app at an address only browsers on this device can open (default off; use: doroko web)" },
  "web.port": { type: "int", help: `its port (1024-65535, default ${SITE_PORT}); another port is another address, where a browser has to get your account again` },
  "editor.enabled": { type: "bool", help: "code editors on this computer may connect and use its chats, each after you approve it (default off; use: doroko vscode)" },
  "backup.remote": { type: "bool", help: "the dashboard may save an encrypted backup of what Doroko keeps on this device, without the device's keys (default on)" },
  "files.write": { type: "bool", help: "allow the dashboard Files IDE to edit, create, rename, and delete workspace files (default off)" },
  "desktop.enabled": { type: "bool", help: "allow an authenticated dashboard owner to start view-only screen sharing (default off)" },
  "desktop.control": { type: "bool", help: "also let that dashboard control this device's mouse and keyboard during screen sharing (default off)" },
  "updates.allowRemote": { type: "bool", help: "allow updates initiated from the dashboard (default on)" },
  readOnly: { type: "bool", help: "the dashboard cannot change anything on this device (default off)" },
  gitNetwork: { type: "bool", help: "the dashboard may trigger git fetch/pull/push/clone and network-backed submodule actions (default on)" },
};
const parseCount = (v: string, lo: number, hi: number) => { const n = Number(v); if (!v.trim() || !Number.isInteger(n) || n < lo || n > hi) throw new Error(`"${v}" is not a whole number from ${lo} to ${hi}`); return n; };
const parseBool = (v: string) => { const t = v.toLowerCase(); if (["true", "on", "yes", "1"].includes(t)) return true; if (["false", "off", "no", "0"].includes(t)) return false; throw new Error(`"${v}" is not on/off (true/false)`); };

/** Effective value of one key (what the daemon actually enforces). */
export function getKey(key: string): unknown {
  const k = KEYS[key]; if (!k) throw new Error(`unknown policy key "${key}" (see: doroko policy keys)`);
  const a = agentPolicy(), f = filesPolicy(), u = updatePolicy(), o = ownerPolicy(), d = remoteDesktopPolicy();
  switch (key) {
    case "allowedRoots": return listAllowed().extra;
    case "deniedPaths": return strs(readPolicy().deniedPaths);
    case "agents.enabled": return a.enabled;
    case "browser.enabled": return browserPolicy().enabled;
    case "agents.max": return a.max;
    case "agents.usageEvery": return a.usageEvery;
    case "agents.remoteShell": return a.remoteShell;
    case "agents.remoteMessages": return a.remoteMessages;
    case "agents.remoteFiles": return a.remoteFiles;
    case "web.enabled": return sitePolicy().enabled;
    case "web.port": return sitePolicy().port;
    case "editor.enabled": return editorPolicy().enabled;
    case "backup.remote": return backupPolicy().remote;
    case "files.write": return f.write;
    case "terminal.enabled": return terminalPolicy().enabled;
    case "desktop.enabled": return d.enabled;
    case "desktop.control": return d.control;
    case "updates.allowRemote": return u.allowRemote;
    case "readOnly": return o.readOnly; default: return o.gitNetwork;
  }
}

/** Set a boolean key by its dotted name. Folder lists have their own commands (they need path checks). */
export function setKey(key: string, value: string) {
  const k = KEYS[key]; if (!k) throw new Error(`unknown policy key "${key}" (see: doroko policy keys)`);
  if (k.type === "paths") throw new Error(`${key} holds folders: use ${key === "allowedRoots" ? "doroko allow / disallow" : "doroko deny / undeny"}`);
  const v = key === "agents.usageEvery" ? parseCount(value, 0, 50) : key === "web.port" ? parseCount(value, 1024, 65535) : k.type === "int" ? parseCount(value, 0, 100) : parseBool(value);
  const p = readPolicy();
  const [a, b] = key.split(".");
  if (b) p[a!] = { ...(p[a!] && typeof p[a!] === "object" ? p[a!] : {}), [b]: v }; else p[a!] = v;
  writePolicy(p);
}

/** Delete policy.json: back to the defaults (home only, agents off, nothing denied). */
export function resetPolicy() { rmSync(file(), { force: true }); }

/** Human-readable summary of the effective policy. */
export function describePolicy(): string {
  const { home, extra } = listAllowed();
  const a = agentPolicy(), f = filesPolicy(), u = updatePolicy(), o = ownerPolicy(), d = remoteDesktopPolicy();
  const denied = strs(readPolicy().deniedPaths);
  return [
    "Allowed folders (the dashboard can only browse and add workspaces inside these):",
    `  ${home}   (home, always allowed)`,
    ...extra.map((r) => `  ${r}`),
    ...(denied.length ? ["", "Protected folders (hidden even inside allowed ones):", ...denied.map((r) => `  ${r}`)] : []),
    "",
    `Read-only mode     ${o.readOnly ? "ON: the dashboard cannot change anything here" : "off"}`,
    `File editing       ${f.write && !o.readOnly ? "ON (dashboard Files IDE can write/create/rename/delete)" : f.write ? "ON in config, but blocked by Read-only mode" : "off (view only)"}`,
    `Git network        ${o.gitNetwork ? "allowed (fetch / pull / push / clone / submodules)" : "BLOCKED"}`,
    `Remote browser    ${browserPolicy().enabled ? (o.readOnly ? "ON in config, but blocked by Read-only mode" : "ON (the dashboard can open a headless browser on this device)") : "off (turn on with: doroko browser on)"}`,
    `Remote shell       ${terminalPolicy().enabled ? (o.readOnly ? "ON in config, but blocked by Read-only mode" : "ON (the dashboard can open a terminal on this device)") : "OFF (the dashboard cannot open a terminal)"}`,
    `Web app here       ${sitePolicy().enabled ? `ON at http://127.0.0.1:${sitePolicy().port} (only browsers on this device can open it)` : "off (turn on with: doroko web)"}`,
    `Agent sessions     ${a.enabled ? "ON (full CLI access in every mode)" : "off"}`,
    `Other devices' agents: run commands here   ${a.remoteShell ? (terminalPolicy().enabled && !o.readOnly ? "ALLOWED (each command approved where the agent runs)" : "on in config, but blocked by the remote shell / read-only settings") : "off"}`,
    `Other devices' agents: send files here      ${a.remoteFiles ? (!o.readOnly ? "ALLOWED (each file approved where the agent runs)" : "on in config, but blocked by the read-only setting") : "off"}`,
    `Other devices' agents: message agents here  ${a.remoteMessages ? (a.enabled && !o.readOnly ? "ALLOWED (each message approved where the agent runs)" : "on in config, but blocked by the agent sessions / read-only settings") : "off"}`,
    `Exposed ports     ${tunnelPolicy().ports.length ? tunnelPolicy().ports.map((x) => `127.0.0.1:${x}`).join(", ") + "  (your other devices can tunnel to these; change with: doroko expose / unexpose)" : "none (no service on this device can be reached through a tunnel)"}`,
    `Agents at once     ${a.max ? `up to ${a.max}` : "no limit"} (change with: doroko policy set agents.max <0-100>, 0 = no limit)`,
    `Limits reminders   ${a.usageEvery ? `agents are told at every ${a.usageEvery}% used` : "off"} (change with: doroko policy set agents.usageEvery <0-50>)`,
    `Remote desktop     ${d.enabled ? "ON (dashboard can request screen sharing)" : "off (local opt-in required)"}`,
    `Remote control     ${d.control ? "ON (dashboard can use this device's mouse and keyboard while sharing)" : "off (view only)"}`,
    `Remote updates     ${u.allowRemote ? "allowed" : "blocked"}`,
    "Update approval    signed release and trusted browser approval required, including CLI updates",
    "",
    `Policy file: ${file()}`,
    "Commands: allow/disallow <folder>, deny/undeny <folder>, readonly on|off, network on|off, files write on|off, terminal on|off, agents on|off, desktop on|off, desktop control on|off, updates, policy set <key> <on|off>, policy keys, policy reset",
  ].join("\n");
}
