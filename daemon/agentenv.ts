import { spawnSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { delimiter } from "node:path";

/**
 * The environment an agent CLI runs with: the same one it would get if you opened a terminal and ran it yourself.
 *
 * The daemon runs as a service (a Windows scheduled task, a launchd agent, a systemd user unit). A service starts with a
 * smaller environment than a terminal, frozen at the moment it started: on macOS and Linux the PATH is usually just
 * /usr/bin:/bin, so Homebrew, nvm, bun, cargo, go and so on are missing, and on Windows PATH changes made after logon are
 * not seen. So the agent gets the daemon's environment, refreshed with what a new terminal would have (the Windows user and
 * system variables from the registry, or the variables of your login shell elsewhere).
 *
 * Agent sessions already run with the CLI's full permissions as this user, so this exposes nothing the agent could not read
 * itself. Only Doroko's own settings (DOROKO_*) are removed, plus the markers that make a CLI think it is nested inside
 * another agent session (which makes Claude Code refuse to start).
 */
const DROP = /^(DOROKO_|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$|CLAUDE_CODE_SSE_PORT$)/i;
const win = process.platform === "win32";
const CACHE_MS = 60_000;
let cached: { at: number; env: Record<string, string> } | null = null;

/** Windows: "  Name    REG_EXPAND_SZ    value" lines of `reg query <key>`. */
export function parseRegQuery(out: string): { name: string; type: string; value: string }[] {
  const rows: { name: string; type: string; value: string }[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s{2,}(\S(?:.*?\S)?)\s{2,}(REG_SZ|REG_EXPAND_SZ)\s{2,}(.*)$/.exec(line);
    if (m) rows.push({ name: m[1]!, type: m[2]!, value: m[3]!.trimEnd() });
  }
  return rows;
}

/** %NAME% references, resolved case-insensitively against `env` (unknown ones stay as written, like Windows does). */
export function expandWin(value: string, env: Record<string, string>): string {
  const lower = new Map(Object.entries(env).map(([k, v]) => [k.toLowerCase(), v]));
  return value.replace(/%([^%;=]+)%/g, (whole, name: string) => lower.get(name.toLowerCase()) ?? whole);
}

/** Joins PATH lists: the fresh one first, then anything only the old one had. Empty entries and repeats are dropped. */
export function mergePath(fresh: string, old: string, sep = delimiter, caseless = win): string {
  const out: string[] = [], seen = new Set<string>();
  for (const p of [...fresh.split(sep), ...old.split(sep)]) {
    const t = p.trim();
    const key = (caseless ? t.toLowerCase() : t).replace(/[\\/]+$/, "");
    if (!t || seen.has(key)) continue;
    seen.add(key); out.push(t);
  }
  return out.join(sep);
}

/** `env -0` output (NUL-separated NAME=value) after the marker line; anything a startup file printed before it is ignored. */
export function parseEnvDump(out: string, marker: string): Record<string, string> {
  const at = out.lastIndexOf(marker);
  if (at < 0) return {};
  const env: Record<string, string> = {};
  for (const item of out.slice(at + marker.length).replace(/^\r?\n/, "").split("\0")) {
    const eq = item.indexOf("=");
    if (eq > 0) env[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return env;
}

function windowsFresh(base: Record<string, string>): Record<string, string> {
  const read = (key: string) => {
    const r = spawnSync("reg", ["query", key], { encoding: "utf8", timeout: 5000, windowsHide: true });
    return r.status === 0 ? parseRegQuery(r.stdout ?? "") : [];
  };
  const machine = read("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment");
  const user = read("HKCU\\Environment");
  if (!machine.length && !user.length) return {};
  const out: Record<string, string> = {};
  const scope = { ...base };
  let machinePath = "", userPath = "";
  for (const rows of [machine, user]) for (const r of rows) {
    const v = r.type === "REG_EXPAND_SZ" ? expandWin(r.value, scope) : r.value;
    if (r.name.toLowerCase() === "path") { if (rows === machine) machinePath = v; else userPath = v; continue; }
    out[r.name] = v; scope[r.name] = v;
  }
  // Windows builds a new process's PATH as the system PATH followed by the user's PATH
  const fresh = [machinePath, userPath].filter(Boolean).join(";");
  if (fresh) out.PATH = fresh;
  return out;
}

function unixShell(base: Record<string, string>) {
  let shell = base.SHELL;
  try { shell ||= userInfo().shell ?? ""; } catch { /* no passwd entry */ }
  shell ||= process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  // a login + interactive shell reads the same startup files a terminal does (.zprofile and .zshrc, .bash_profile and .bashrc)
  return { shell, args: ["-ilc", `printf '\\n%s\\n' ${MARKER}; env -0`], env: { ...base, TERM: "dumb" } };
}
const MARKER = "__DOROKO_ENV_7f3a__";
function unixFresh(base: Record<string, string>): Record<string, string> {
  const s = unixShell(base);
  const r = spawnSync(s.shell, s.args, {
    encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"], env: s.env,
  });
  return r.status === 0 ? parseEnvDump(r.stdout ?? "", MARKER) : {};
}

function freshEnv(base: Record<string, string>): Record<string, string> {
  try { return win ? windowsFresh(base) : unixFresh(base); } catch { return {}; }
}

/** Full CLI environment; on Unix set PWD to the selected workspace because the daemon service inherited PWD can be stale. */
export function agentEnv(extra: Record<string, string> = {}, workspaceCwd?: string): Record<string, string> {
  // A login shell can take seconds to start (nvm, conda...), and nothing else in the daemon runs while it waits for one: so elsewhere than on
  // Windows (where this is a quick registry read) an old answer is used at once and renewed in the background.
  if (!cached || (win && Date.now() - cached.at > CACHE_MS)) { const base = ownEnv(); cached = { at: Date.now(), env: build(base, freshEnv(base)) }; }
  else refreshAgentEnv();
  return { ...cached.env, ...extra, ...(!win && workspaceCwd ? { PWD: workspaceCwd } : {}) };
}
function ownEnv() {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) base[k] = v;
  return base;
}
let refreshing = false;
/** macOS and Linux: renew the environment in the background when it is missing or older than a minute. */
export function refreshAgentEnv() {
  if (win || refreshing || (cached && Date.now() - cached.at <= CACHE_MS)) return;
  refreshing = true;
  void (async () => {
    const base = ownEnv(), s = unixShell(base);
    const proc = Bun.spawn([s.shell, ...s.args], { env: s.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const t = setTimeout(() => proc.kill("SIGKILL"), 20_000);
    try {
      const out = await new Response(proc.stdout).text();
      const fresh = (await proc.exited) === 0 ? parseEnvDump(out, MARKER) : {};
      if (Object.keys(fresh).length || !cached) cached = { at: Date.now(), env: build(base, fresh) };
      else cached.at = Date.now(); // the shell failed this time: keep what worked
    } finally { clearTimeout(t); }
  })().catch(() => {}).finally(() => { refreshing = false; });
}
function build(base: Record<string, string>, fresh: Record<string, string>) {
  const env = { ...base };
  // Windows variable names are case-insensitive: replace an old spelling instead of adding a second one
  const keyOf = new Map(Object.keys(env).map((k) => [win ? k.toLowerCase() : k, k]));
  for (const [k, v] of Object.entries(fresh)) {
    const old = keyOf.get(win ? k.toLowerCase() : k);
    if (old && old !== k) delete env[old];
    env[k] = v;
  }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const oldPath = Object.entries(base).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";
  const freshPath = Object.entries(fresh).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";
  for (const k of Object.keys(env)) if (k.toLowerCase() === "path") delete env[k];
  env[pathKey] = mergePath(freshPath, oldPath);
  for (const k of Object.keys(env)) if (DROP.test(k)) delete env[k];
  env.HOME ??= homedir();
  return env;
}

/** Forget the cached environment (tests, or after the user changed their PATH and wants it picked up at once). */
export function resetAgentEnv() { cached = null; }
