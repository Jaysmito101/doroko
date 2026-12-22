import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, join } from "node:path";
import { DAEMON_VERSION, PROTOCOL_VERSION, cmpVersion } from "../shared/version.ts";
import { detectAgents } from "./agents.ts";
import { checkServer, enrolled, loadConfig } from "./config.ts";
import { configDir } from "./paths.ts";
import { agentPolicy, allowedRoots, browserPolicy, ownerPolicy, policyStatus, updatePolicy } from "./policy.ts";
import { findBrowser } from "./browsercdp.ts";
import { installedExe, isDev, isInstalledBinary, serviceInstalled } from "./service.ts";
import { readStatus, runningDaemon } from "./status.ts";
import { fetchRelease } from "./update.ts";

type Level = "ok" | "warn" | "fail" | "info";
const MARK: Record<Level, string> = { ok: "[ ok ]", warn: "[warn]", fail: "[FAIL]", info: "[ .. ]" };

/**
 * `doroko doctor`: the checks you would otherwise do by hand when a device will not come online. Read-only and local except for
 * two small requests to your own server. Returns a process exit code (1 when something is broken).
 */
export async function runDoctor(): Promise<number> {
  const rows: { level: Level; text: string; hint?: string }[] = [];
  const add = (level: Level, text: string, hint?: string) => rows.push({ level, text, hint });
  const out = () => rows.forEach((r) => { console.log(`${MARK[r.level]} ${r.text}`); if (r.hint) console.log(`       ${r.hint}`); });

  console.log(`doroko doctor  (v${DAEMON_VERSION}, protocol ${PROTOCOL_VERSION}, ${platform()} ${process.arch})\n`);

  // 1. enrolment / config
  if (!enrolled()) {
    add("fail", "this machine is not enrolled", "Generate an install command in the dashboard (Devices > Add device) and run it here.");
    out(); return 1;
  }
  let cfg: ReturnType<typeof loadConfig>;
  try { cfg = loadConfig(); add("ok", `enrolled with ${cfg.server}`); }
  catch (e) { add("fail", `config problem: ${e instanceof Error ? e.message : e}`, `Config lives in ${configDir()}. Re-run the install command from the dashboard.`); out(); return 1; }
  try { checkServer(cfg.server); } catch (e) { add("fail", String(e instanceof Error ? e.message : e)); }

  // 2. the daemon process
  const st = runningDaemon(), persisted = readStatus();
  if (persisted?.state === "revoked") add("fail", "the server removed this device", "Run `doroko uninstall`, or enroll again with a new install command from the dashboard.");
  else if (!st) add("fail", "the daemon is not running", "Start it with `doroko start`; if it keeps stopping, see `doroko logs`.");
  else {
    add("ok", `daemon running (pid ${st.pid}, v${st.version})`);
    if (st.state === "connected") add("ok", "connected to the server");
    else add("warn", `daemon state: ${st.state}${st.lastError ? ` (${st.lastError})` : ""}`, "See `doroko logs` for the history.");
  }

  // 3. can we reach the server at all, and does it accept our credentials
  let reachable = false;
  try {
    const t0 = Date.now();
    const r = await fetch(cfg.server, { redirect: "manual", signal: AbortSignal.timeout(8000) });
    reachable = true; add("ok", `server reachable (HTTP ${r.status}, ${Date.now() - t0} ms)`);
  } catch (e) {
    add("fail", `cannot reach ${cfg.server}: ${e instanceof Error ? e.message : e}`, "Check the machine's network/DNS/proxy, and that the server is up.");
  }
  if (reachable) {
    try {
      const rel = await fetchRelease(cfg);
      add("ok", "the server accepts this device's credentials");
      const c = cmpVersion(DAEMON_VERSION, rel.version);
      if (c < 0) add("warn", `a newer daemon is available (v${rel.version}, this is v${DAEMON_VERSION})`, "Run `doroko update`.");
      else if (c > 0) add("warn", `this daemon (v${DAEMON_VERSION}) is newer than the server's (v${rel.version})`, "Update the server to match.");
      else add("ok", `daemon is up to date (v${DAEMON_VERSION})`);
      if (rel.protocol < PROTOCOL_VERSION) add("warn", `the server speaks an older protocol (${rel.protocol} < ${PROTOCOL_VERSION})`, "Some features need a server update.");
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      add("fail", m, /not recognise/.test(m) ? "The server deleted this device. Run `doroko uninstall` or re-enroll." : undefined);
    }
  }

  // 4. how it starts and how you reach it
  if (isDev) add("info", "running from source (no installed service to check)");
  else if (isInstalledBinary()) {
    if (serviceInstalled()) add("ok", "background service is installed (starts automatically)");
    else add("warn", "no background service is installed", "The daemon will not start after a reboot/login. Re-run the install command to set it up.");
    const onPath = platform() === "win32"
      ? (process.env.PATH ?? "").split(delimiter).some((p) => p.replace(/[\\/]+$/, "").toLowerCase() === configDir().replace(/[\\/]+$/, "").toLowerCase())
      : (process.env.PATH ?? "").split(delimiter).includes(join(homedir(), ".local", "bin"));
    if (onPath) add("ok", "the `doroko` command is on PATH");
    else add("warn", "the `doroko` command is not on PATH in this terminal", platform() === "win32" ? "Open a new terminal (the installer added it to your user PATH)." : "Add ~/.local/bin to PATH (export PATH=\"$HOME/.local/bin:$PATH\").");
    if (!existsSync(installedExe())) add("fail", `installed binary is missing: ${installedExe()}`);
  } else add("info", "this binary is not the installed copy; service and PATH checks skipped");

  // 5. what the dashboard needs on this machine
  const git = Bun.spawnSync(["git", "--version"], { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true });
  if (git.exitCode === 0) add("ok", git.stdout.toString().trim());
  else add("fail", "git was not found on PATH", "Workspaces, diffs and history need git installed on this machine.");
  try {
    const found = (await detectAgents()).filter((a) => a.installed).map((a) => a.name);
    add(found.length ? "ok" : "info", found.length ? `agents found: ${found.join(", ")}` : "no coding agents (Claude Code, Codex, opencode, Antigravity CLI) found");
  } catch { add("warn", "could not check for agents"); }

  // 6. the owner's policy, so surprises are visible
  const o = ownerPolicy(), a = agentPolicy(), u = updatePolicy(), roots = allowedRoots();
  const exeBrowser = findBrowser();
  add(browserPolicy().enabled && !exeBrowser ? "warn" : "info", `remote browser: ${browserPolicy().enabled ? "ON" : "off"}${exeBrowser ? `, browser found (${exeBrowser.split(/[\\/]/).pop()})` : ", no Chromium-based browser found (install Microsoft Edge, Google Chrome or Chromium, or set DOROKO_BROWSER_PATH)"}`, "Turn it on or off with `doroko browser on|off`.");
  const ps = policyStatus();
  if (ps.error) add("warn", `the policy file ${ps.file} cannot be read (${ps.error}): every setting is at its default until it is fixed`, "Fix or delete the file, then `doroko policy` shows what applies.");
  add("info", `other devices' agents here: commands ${a.remoteShell ? "ALLOWED" : "off"}, messages ${a.remoteMessages ? "ALLOWED" : "off"}, files ${a.remoteFiles ? "ALLOWED" : "off"} (policy file: ${ps.file}${ps.exists ? "" : ", not created yet"})`, "Change with `doroko policy set agents.remoteShell on` / `agents.remoteMessages on` / `agents.remoteFiles on`, on THIS device.");
  add("info", `policy: ${roots.length} allowed folder${roots.length === 1 ? "" : "s"}, agents ${a.enabled ? "on" : "off"}, remote updates ${u.allowRemote ? "allowed" : "blocked"}${o.readOnly ? ", READ-ONLY" : ""}${o.gitNetwork ? "" : ", git network BLOCKED"}`, "Details: `doroko policy`.");

  out();
  const fails = rows.filter((r) => r.level === "fail").length, warns = rows.filter((r) => r.level === "warn").length;
  console.log(`\n${fails ? `${fails} problem${fails === 1 ? "" : "s"} found.` : warns ? `No problems; ${warns} thing${warns === 1 ? "" : "s"} worth a look.` : "Everything looks good."}`);
  return fails ? 1 : 0;
}
