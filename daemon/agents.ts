import { existsSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, join } from "node:path";

/**
 * Agent connector registry. Each connector describes how to FIND an installed coding agent.
 * Detection only runs `<binary> --version` (fixed argv, no shell, 5s timeout) and checks whether
 * its config directory exists. It never reads credentials/config contents.
 * (Launching agent sessions is a separate, approval-gated feature.)
 */
type Connector = {
  id: string; name: string; bins: string[]; extraDirs: string[]; configDirs: string[];
  /** Can the dashboard start read-only sessions with it? Only when its CLI has a verifiably enforced read-only mode. */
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
    // Google Antigravity CLI ("agy"). Detected, but sessions are NOT offered: its documented CLI has no enforced read-only mode
    // (`--mode plan` only prefixes the prompt; limits live in the user's own settings.json and headless runs merely soft-deny
    // actions needing approval). Our sessions promise read-only, so they stay off until that can be verified.
    id: "antigravity", name: "Antigravity CLI", bins: ["agy"],
    extraDirs: [join(localAppData, "agy", "bin"), join(h, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"],
    configDirs: [join(h, ".gemini", "antigravity-cli")], sessions: false,
    note: "Detected only. Sessions are not available: the Antigravity CLI has no enforceable read-only mode.",
  },
];

const exts = win ? [".exe", ".cmd", ".bat", ""] : [""];

export function findBinary(c: Connector): string | null {
  for (const b of c.bins) {
    const w = Bun.which(b);
    if (w) return w;
  }
  const dirs = [...c.extraDirs, ...(process.env.PATH ?? "").split(delimiter)];
  for (const d of dirs) for (const b of c.bins) for (const e of exts) {
    const p = join(d, b + e);
    try { if (statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

async function version(bin: string): Promise<string> {
  try {
    const proc = Bun.spawn([bin, "--version"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, env: { PATH: process.env.PATH ?? "", HOME: h, USERPROFILE: h, SystemRoot: process.env.SystemRoot ?? "" } });
    const t = setTimeout(() => proc.kill(), 5000);
    const out = await new Response(proc.stdout).text();
    clearTimeout(t);
    return out.split("\n")[0]!.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80);
  } catch { return ""; }
}

export async function detectAgents() {
  return Promise.all(CONNECTORS.map(async (c) => {
    const bin = findBinary(c);
    const cfg = c.configDirs.filter((d) => existsSync(d)).length > 0;
    return {
      id: c.id, name: c.name,
      installed: !!bin, path: bin ?? "", version: bin ? await version(bin) : "",
      hasConfig: cfg, // a config dir exists => it has been run on this machine before
      sessions: c.sessions, note: c.note ?? "",
    };
  }));
}
