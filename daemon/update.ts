import { chmodSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { arch, platform } from "node:os";
import { DAEMON_VERSION, PROTOCOL_VERSION, cmpVersion, freshness, platformKey, type Freshness } from "../shared/version.ts";
import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";
import { updatePolicy } from "./policy.ts";
import { installedExe, isDev, isInstalledBinary, restartProcess } from "./service.ts";
import { patchStatus } from "./status.ts";

/**
 * Self-update. The daemon asks the server what it offers, downloads the binary for its own platform, verifies the
 * SHA-256 the server published, runs the new binary once (`version`) to prove it is intact and is the advertised
 * release, then swaps it in and restarts. Triggered by `doroko update`, by the dashboard (daemon.update RPC, unless
 * the device owner disabled remote updates) or automatically when the server says the daemon is too old.
 * Trust model: same as the installer, i.e. you trust your own server; the hash protects against corruption and
 * a tampered download, not against a compromised server. (Code signing is a future hardening step.)
 */
export type Release = { version: string; protocol: number; minDaemonProtocol: number; platforms: Record<string, { sha256: string; size: number }> };

export async function fetchRelease(cfg: Config): Promise<Release> {
  const r = await fetch(`${cfg.server}/api/device/release`, {
    headers: { authorization: `Bearer ${cfg.deviceId}.${cfg.secret}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 401) throw new Error("the server does not recognise this device");
  if (!r.ok) throw new Error(`the server answered ${r.status}`);
  const j = (await r.json()) as Release;
  if (typeof j?.version !== "string" || !/^[0-9A-Za-z.+-]{1,32}$/.test(j.version) || typeof j.platforms !== "object" || !j.platforms) throw new Error("unexpected release data from the server");
  return { ...j, protocol: Number.isSafeInteger(j.protocol) ? j.protocol : 1, minDaemonProtocol: Number.isSafeInteger(j.minDaemonProtocol) ? j.minDaemonProtocol : 1 };
}

export type UpdateCheck = { current: string; latest: string; protocol: number; serverProtocol: number; state: Freshness; platform: string | null; available: boolean };
export async function checkUpdate(cfg: Config): Promise<UpdateCheck & { release: Release }> {
  const release = await fetchRelease(cfg);
  const key = platformKey(platform(), arch());
  const state = freshness(DAEMON_VERSION, release.version);
  return { current: DAEMON_VERSION, latest: release.version, protocol: PROTOCOL_VERSION, serverProtocol: release.protocol, state, platform: key, available: state === "outdated" && !!key && !!release.platforms[key], release };
}

const exePath = () => installedExe();

/** Download, verify and install the server's release. Returns null when already current (and !force). Does NOT restart. */
export async function applyUpdate(cfg: Config, opts: { force?: boolean; log?: (m: string) => void } = {}): Promise<{ from: string; to: string } | null> {
  const log = opts.log ?? (() => {});
  if (isDev) throw new Error("running from source; update with git instead");
  if (!isInstalledBinary()) throw new Error("this is not the installed copy of doroko, so it cannot replace itself");
  const chk = await checkUpdate(cfg);
  if (!chk.platform || !chk.release.platforms[chk.platform]) throw new Error(`the server has no build for ${platform()}/${arch()}`);
  if (!opts.force && cmpVersion(chk.latest, DAEMON_VERSION) <= 0) return null;
  const asset = chk.release.platforms[chk.platform]!;

  const exe = exePath(), next = platform() === "win32" ? exe.replace(/\.exe$/i, "") + ".new.exe" : exe + ".new", old = `${exe}.old-${Date.now()}`; // Windows only runs files that end in .exe
  rmSync(next, { force: true });
  log(`downloading ${chk.latest} for ${chk.platform} (${(asset.size / 1048576).toFixed(0)} MB)`);
  const res = await fetch(`${cfg.server}/dl/${chk.platform}`, { redirect: "error", signal: AbortSignal.timeout(15 * 60_000) });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  await Bun.write(next, res);

  const got = new Bun.CryptoHasher("sha256").update(readFileSync(next)).digest("hex");
  if (got !== asset.sha256) { rmSync(next, { force: true }); throw new Error("checksum mismatch: the download is corrupt or was tampered with; not installing"); }
  log("checksum verified");
  try { chmodSync(next, 0o700); } catch {}
  if (platform() === "darwin") Bun.spawnSync(["xattr", "-d", "com.apple.quarantine", next], { stdout: "ignore", stderr: "ignore" });

  log("running a self-check on the new binary");
  // prove the new binary runs and is the release the server advertised
  const probe = Bun.spawnSync([next, "version"], { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, timeout: 20_000 });
  const reported = probe.stdout.toString().trim();
  if (probe.exitCode !== 0 || reported !== chk.latest) { rmSync(next, { force: true }); throw new Error(`the downloaded binary failed its self-check (reported "${reported.slice(0, 40)}", expected ${chk.latest}); not installing`); }

  log("self-check passed; swapping the binary");
  // swap. Unix: atomic rename over the running file. Windows: a running exe can be renamed but not overwritten.
  if (platform() === "win32") {
    renameSync(exe, old); // unique name: an earlier leftover may still be locked
    try { renameSync(next, exe); } catch (e) { renameSync(old, exe); throw e; } // roll back
  } else renameSync(next, exe);
  log(`installed ${chk.latest} (was ${DAEMON_VERSION})`);
  return { from: DAEMON_VERSION, to: chk.latest };
}

/** Removes the previous binary left behind by a Windows update. Call at daemon start. */
export function cleanupOldBinary() {
  // Best effort: right after an update the previous binary can still be locked by the process that is exiting (Windows).
  // This must never throw: it runs at startup, before the crash handlers are installed. Leftovers go on a later start.
  try {
    if (!isInstalledBinary()) return;
    const exe = exePath(), dir = dirname(exe), prefix = basename(exe) + ".old";
    for (const f of readdirSync(dir)) if (f.startsWith(prefix)) { try { rmSync(join(dir, f), { force: true }); } catch {} }
  } catch {}
}

let busy = false;
/** Daemon-side: update, then restart the process (exit 75 under a supervisor, or re-launch if unsupervised). */
export async function updateAndRestart(logger: Logger, cfg: Config, reason: string, force = false) {
  if (busy) return;
  busy = true;
  try {
    logger.info(`update: starting (${reason})`);
    patchStatus({ state: "updating", lastError: "" });
    const r = await applyUpdate(cfg, { force, log: (m) => logger.info("update: " + m) });
    if (!r) { logger.info("update: already up to date"); patchStatus({ state: "connected" }); busy = false; return; }
    logger.info(`update: restarting into ${r.to}`);
    restartProcess();
  } catch (e) {
    logger.error(`update failed: ${e instanceof Error ? e.message : e}`);
    patchStatus({ state: "disconnected", lastError: `update failed: ${e instanceof Error ? e.message : e}` });
    busy = false;
  }
}

export const remoteUpdatesAllowed = () => updatePolicy().allowRemote;
