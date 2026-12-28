import { existsSync, lstatSync, readlinkSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { configDir } from "./paths.ts";
import { pidAlive, readStatus, runningDaemon } from "./status.ts";

/**
 * OS integration: start/stop/uninstall through whatever supervises the daemon (Windows scheduled task,
 * systemd user unit, launchd agent), and the `doroko` command on PATH. Every external command uses a fixed
 * argv (no shell) and paths derived from our own config dir.
 */
const win = platform() === "win32", mac = platform() === "darwin";
export const TASK = process.env.DOROKO_TASK || "DorokoDaemon"; // override is for tests, so they never touch the real task
export const exeName = win ? "doroko.exe" : "doroko";
const LABEL = "dev.doroko.daemon";
const norm = (p: string) => (win || mac ? p.toLowerCase() : p);

/** Running from source (`bun daemon/main.ts`) rather than the installed single-file binary. */
export const isDev = /(^|[\\/])bun(\.exe)?$/i.test(process.execPath);
/** True only for the real installed binary (…/Doroko/doroko[.exe]). Dev runs never touch OS service state. */
// Captured at load: on Windows a running exe that gets renamed (self-update) reports its NEW name as its path, so anything
// that relaunches us must use the installed path, never process.execPath after an update.
const BOOT_EXE = process.execPath;
export const bootExePath = BOOT_EXE;
export const installedExe = () => join(configDir(), exeName);
export const isInstalledBinary = () => !isDev && norm(BOOT_EXE) === norm(installedExe());
const selfCmd = () => (isDev ? [process.execPath, Bun.main] : isInstalledBinary() ? [installedExe()] : [BOOT_EXE]);

function sh(cmd: string[]): { code: number; out: string } {
  try {
    const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true });
    return { code: p.exitCode ?? 1, out: (p.stdout.toString() + p.stderr.toString()).trim() };
  } catch (e) { return { code: 127, out: String(e) }; }
}
const uid = () => String(process.getuid?.() ?? 0);
const unitPath = () => join(homedir(), ".config", "systemd", "user", "doroko.service");
const plistPath = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const cliLink = () => join(homedir(), ".local", "bin", "doroko");

export function serviceInstalled(): boolean {
  if (win) return sh(["schtasks", "/Query", "/TN", TASK]).code === 0;
  if (mac) return existsSync(plistPath());
  return existsSync(unitPath());
}

/** Start an unsupervised background copy. It knows it is unsupervised (DOROKO_UNSUPERVISED) so it can recycle itself. */
export function spawnDetached() {
  const [bin, ...args] = selfCmd();
  const p = Bun.spawn([bin!, ...args, "run"], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true, detached: true,
    env: { ...process.env, DOROKO_UNSUPERVISED: "1" },
  } as any);
  p.unref();
}

/** Restart this very process: exit non-zero so the OS supervisor relaunches it, or relaunch ourselves if unsupervised. */
export function restartProcess() {
  if (process.env.DOROKO_UNSUPERVISED === "1") { try { spawnDetached(); } catch {} setTimeout(() => process.exit(0), 400); }
  else setTimeout(() => process.exit(75), 400);
}

/** Start the daemon in the background, preferably via the OS supervisor so it is restarted on crashes. */
export function startDaemon(): string {
  if (serviceInstalled()) {
    const r = win ? sh(["schtasks", "/Run", "/TN", TASK])
      : mac ? (sh(["launchctl", "kickstart", `gui/${uid()}/${LABEL}`]).code === 0 ? { code: 0, out: "" } : sh(["launchctl", "bootstrap", `gui/${uid()}`, plistPath()]))
      : sh(["systemctl", "--user", "start", "doroko.service"]);
    if (r.code === 0) return "started (managed by the system service)";
  }
  spawnDetached();
  return "started in the background (not managed by a system service, so it will not restart itself)";
}

export async function stopDaemon(): Promise<string> {
  const st = readStatus();
  if (serviceInstalled()) {
    if (win) sh(["schtasks", "/End", "/TN", TASK]);
    else if (mac) sh(["launchctl", "kill", "SIGTERM", `gui/${uid()}/${LABEL}`]);
    else sh(["systemctl", "--user", "stop", "doroko.service"]);
  }
  if (st && st.pid !== process.pid && pidAlive(st.pid)) { try { process.kill(st.pid); } catch {} }
  for (let i = 0; i < 30; i++) { // up to ~6s for a clean exit
    if (!st || st.pid === process.pid || !pidAlive(st.pid)) return "stopped";
    await Bun.sleep(200);
  }
  return "asked to stop, but the process is still alive";
}

// ---------------- uninstall ----------------
const psQuote = (s: string) => "'" + s.replace(/'/g, "''") + "'";

function removeFromWindowsPath(dir: string) {
  const script = `$d=${psQuote(dir)}.TrimEnd('\\'); $p=[Environment]::GetEnvironmentVariable('Path','User'); ` +
    `$n=(($p -split ';') | Where-Object { $_ -and $_.TrimEnd('\\') -ine $d }) -join ';'; [Environment]::SetEnvironmentVariable('Path',$n,'User')`;
  return sh(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);
}

/** Tell the owner's other devices that this one leaves (best effort). The daemon has the connections, so it does the telling. */
async function sayGoodbye(steps: string[], fromDaemon: boolean) {
  let told = false;
  try {
    const { leave, leavingFile } = await import("./peerruntime.ts");
    if (fromDaemon) told = await leave() > 0;
    else if (runningDaemon()?.state === "connected") {
      writeFileSync(leavingFile(), "");
      for (let i = 0; i < 45 && existsSync(leavingFile()); i++) await Bun.sleep(200); // it looks every 5 seconds
      told = !existsSync(leavingFile());
      rmSync(leavingFile(), { force: true });
    }
  } catch { /* the person can remove it in the dashboard */ }
  steps.push(told ? "told your other devices" : "your other devices could not be told: remove this one in the dashboard");
}

/**
 * Remove Doroko from this machine: stop it, delete the service and PATH entry, tell the owner's other devices,
 * delete the binary, config, secrets and logs. When running from source (dev) only the data files are removed.
 */
export async function uninstall(opts: { fromDaemon?: boolean } = {}): Promise<string[]> {
  const steps: string[] = [];
  const dir = configDir();
  await sayGoodbye(steps, !!opts.fromDaemon);
  // When the running daemon uninstalls itself it must not stop its own supervisor mid-way: it removes the service
  // definition, then exits (code 0 => nothing restarts it).
  if (!opts.fromDaemon) steps.push("daemon: " + (await stopDaemon()));

  if (isInstalledBinary()) {
    if (win) {
      sh(["schtasks", "/Delete", "/TN", TASK, "/F"]); steps.push("removed the scheduled task");
      removeFromWindowsPath(dir); steps.push("removed Doroko from your PATH");
    } else {
      if (mac) { if (!opts.fromDaemon) sh(["launchctl", "bootout", `gui/${uid()}/${LABEL}`]); try { unlinkSync(plistPath()); } catch {} }
      else {
        sh(["systemctl", "--user", "disable", ...(opts.fromDaemon ? [] : ["--now"]), "doroko.service"]);
        try { unlinkSync(unitPath()); } catch {}
        sh(["systemctl", "--user", "daemon-reload"]);
      }
      steps.push("removed the system service");
      try { // only remove the PATH link if it is ours
        if (lstatSync(cliLink()).isSymbolicLink() && norm(readlinkSync(cliLink())) === norm(join(dir, exeName))) { unlinkSync(cliLink()); steps.push("removed the doroko command"); }
      } catch {}
    }
    if (win) { // the running exe is locked: let a detached helper delete the folder once we have exited
      Bun.spawn(["cmd.exe", "/c", `ping -n 4 127.0.0.1 >nul & rmdir /s /q "${dir}"`], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true, detached: true } as any).unref();
      steps.push("deleting the install folder as this process exits");
    } else { rmSync(dir, { recursive: true, force: true }); steps.push("deleted the install folder"); }
  } else {
    for (const f of ["config.json", "status.json", "daemon.log", "daemon.log.1", "workspaces.json"]) rmSync(join(dir, f), { force: true });
    steps.push("(running from source) removed config, status and logs only");
  }
  return steps;
}
