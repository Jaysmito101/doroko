import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { refreshAgentEnv } from "./agentenv.ts";
import { agentPolicy } from "./policy.ts";

/**
 * Agent connector registry. Each connector describes how to FIND an installed coding agent.
 * Detection only runs `<binary> --version` (fixed argv, no shell, 5s timeout) and checks whether
 * its config directory exists. It never reads credentials/config contents.
 * Agent sessions and usage reads are separate, opt-in dashboard features.
 */
type Connector = {
  id: string; name: string; bins: string[]; extraDirs: string[]; configDirs: string[];
  /** Can the dashboard start an agent session with this CLI? */
  sessions: boolean; note?: string;
};

const h = homedir();
const win = platform() === "win32";
const appdata = process.env.APPDATA ?? join(h, "AppData", "Roaming");
const localAppData = process.env.LOCALAPPDATA ?? join(h, "AppData", "Local");

export const CONNECTORS: Connector[] = [
  {
    id: "claude-code", name: "Claude Code", bins: ["claude"],
    extraDirs: [join(h, ".claude", "local"), join(h, ".local", "bin"), join(h, ".npm-global", "bin"), join(appdata, "npm"), "/opt/homebrew/bin", "/usr/local/bin"],
    configDirs: [join(h, ".claude")], sessions: true,
  },
  {
    id: "codex", name: "OpenAI Codex", bins: ["codex"],
    extraDirs: [join(h, ".local", "bin"), join(h, ".npm-global", "bin"), join(appdata, "npm"), join(h, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"],
    configDirs: [join(h, ".codex")], sessions: true,
  },
  {
    id: "opencode", name: "opencode", bins: ["opencode"],
    extraDirs: [join(h, ".opencode", "bin"), join(h, ".local", "bin"), join(h, ".npm-global", "bin"), join(appdata, "npm"), join(h, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"],
    configDirs: [join(h, ".config", "opencode"), join(h, ".opencode"), join(h, ".local", "share", "opencode")], sessions: true,
  },
  {
    // Google Antigravity CLI ("agy"). Its per-run settings and CLI flags enable the selected agent mode.
    id: "antigravity", name: "Antigravity CLI", bins: ["agy"],
    extraDirs: [join(localAppData, "agy", "bin"), join(h, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"],
    configDirs: [join(h, ".gemini", "antigravity-cli")], sessions: true,
  },
];

const exts = win ? [".exe", ".cmd", ".bat", ""] : [""];

/** Bun.which with the PATH as it is NOW (by default it keeps the PATH the process started with). */
const which = (name: string) => Bun.which(name, { PATH: process.env.PATH ?? "" });

/**
 * A Windows .cmd/.bat shim (what npm and some installers leave on PATH) cannot be started without a shell, which Doroko never uses.
 * Most of them only forward to a native .exe, so find that: a path the shim itself names, or an .exe shipped in a package next to it.
 */
export function resolveShim(shim: string, bins: string[]): string | null {
  if (!win || !/\.(cmd|bat)$/i.test(shim)) return shim;
  // looking through every installed package takes seconds on a slow disk and nothing else runs meanwhile: once per version of the shim
  let key = shim;
  try { key += "|" + statSync(shim).mtimeMs; } catch {}
  const known = shims.get(key);
  if (known && existsSync(known)) return known;
  const exe = findShimTarget(shim, bins);
  if (exe) shims.set(key, exe);
  return exe;
}
const shims = new Map<string, string>();
function findShimTarget(shim: string, bins: string[]): string | null {
  const dir = dirname(shim);
  let text = "";
  try { text = readFileSync(shim, "utf8").slice(0, 8192); } catch {}
  for (const m of text.matchAll(/"([^"\r\n]*\.exe)"/gi)) {
    const p = m[1]!.replace(/%~?dp0%?[\/]?/i, dir + sep);
    try { if (isAbsolute(p) && statSync(p).isFile()) return p; } catch {}
  }
  const found = (root: string, depth: number): string | null => {
    let entries: string[] = [];
    try { entries = readdirSync(root); } catch { return null; }
    for (const b of bins) if (entries.includes(b + ".exe")) return join(root, b + ".exe");
    if (depth <= 0) return null;
    for (const e of entries) {
      if (e === ".bin" || e.startsWith(".")) continue;
      try { if (!statSync(join(root, e)).isDirectory()) continue; } catch { continue; }
      const r = found(join(root, e), depth - 1);
      if (r) return r;
    }
    return null;
  };
  return found(join(dir, "node_modules"), 5) ?? shim;
}

const found = new Map<string, { at: number; bin: string }>();
const FOUND_MS = 60_000;
/** Where a connector's CLI is. A hit is remembered for a minute (while the file is still there): the search reads many folders. */
export function findBinary(c: Connector): string | null {
  const key = `${c.id}|${process.env.PATH ?? ""}`, hit = found.get(key);
  if (hit && Date.now() - hit.at < FOUND_MS && existsSync(hit.bin)) return hit.bin;
  const bin = searchBinary(c);
  if (bin) found.set(key, { at: Date.now(), bin }); else found.delete(key);
  return bin;
}
function searchBinary(c: Connector): string | null {
  for (const b of c.bins) {
    // Prefer the native Windows executable over a PATH .cmd/.bat shim. Bun can execute
    // the .exe directly without routing CLI arguments through a command shell.
    if (win) {
      const executable = which(`${b}.exe`);
      if (executable) return executable;
    }
    const w = which(b);
    if (w && (!win || !/\.(cmd|bat)$/i.test(w))) return w;
  }
  const dirs = [...c.extraDirs, ...(process.env.PATH ?? "").split(delimiter)];
  // First search all configured locations for native executables before considering shims.
  const searchExts = win ? [".exe"] : exts;
  for (const d of dirs) for (const b of c.bins) for (const e of searchExts) {
    const p = join(d, b + e);
    try { if (statSync(p).isFile()) return p; } catch {}
  }
  for (const d of dirs) for (const b of c.bins) for (const e of win ? [".cmd", ".bat", ""] : []) {
    const p = join(d, b + e);
    try { if (statSync(p).isFile()) return resolveShim(p, c.bins) ?? p; } catch {}
  }
  // Keep the existing PATH lookup as the final fallback on non-Windows systems.
  if (!win) for (const b of c.bins) {
    const w = Bun.which(b);
    if (w) return w;
  }
  return null;
}

const versions = new Map<string, string>();
/** `<cli> --version`, asked once per installed file: starting these CLIs is heavy, and every page that lists agents wants it. */
async function version(bin: string): Promise<string> {
  let key = bin;
  try { const s = statSync(bin); key = `${bin}|${s.mtimeMs}|${s.size}`; } catch {}
  const known = versions.get(key);
  if (known) return known;
  const v = await askVersion(bin);
  if (v) versions.set(key, v);
  return v;
}
async function askVersion(bin: string): Promise<string> {
  try {
    const proc = Bun.spawn([bin, "--version"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, env: { PATH: process.env.PATH ?? "", HOME: h, USERPROFILE: h, SystemRoot: process.env.SystemRoot ?? "" } });
    const t = setTimeout(() => proc.kill(), 5000);
    const out = await new Response(proc.stdout).text();
    clearTimeout(t);
    const first = out.split("\n")[0]!.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80);
    return /^[{[]/.test(first) || !/\d/.test(first) ? "" : first; // a version line has a digit and is not JSON; anything else is not shown
  } catch { return ""; }
}

export async function detectAgents() {
  refreshAgentEnv(); // someone is about to use an agent: have a fresh environment ready
  return Promise.all(CONNECTORS.map(async (c) => {
    const bin = findBinary(c);
    const cfg = c.configDirs.filter((d) => existsSync(d)).length > 0;
    return {
      id: c.id, name: c.name,
      installed: !!bin, path: bin ?? "", version: bin ? await version(bin) : "",
      hasConfig: cfg, // a config dir exists => it has been run on this machine before
      sessions: c.sessions, note: c.note ?? "",
      images: c.id !== "antigravity", // can take pasted images in a chat (see agentchat.ts)
      enabled: agentPolicy().enabled, // the device owner has switched agent sessions on (doroko agents on)
    };
  }));
}
