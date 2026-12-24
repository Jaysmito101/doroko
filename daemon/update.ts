import { chmodSync, closeSync, copyFileSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { arch, platform } from "node:os";
import { verifySignedRelease, trustedReleaseKeys, type ReleasePublicKey, type SignedRelease } from "../shared/release.ts";
import { DAEMON_VERSION, PROTOCOL_VERSION, cmpVersion, freshness, type Freshness } from "../shared/version.ts";
import { builtLibc, platformKey } from "../shared/platform.ts";
import { releaseHash } from "../shared/updateapproval.ts";
import { NOT_AUTHORIZED, pinned, requireUpdateApproval } from "./account.ts";
import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { updatePolicy } from "./policy.ts";
import { bootExePath, installedExe, isDev, isInstalledBinary, restartProcess } from "./service.ts";
import { patchStatus } from "./status.ts";
import { request, sendNotice } from "./uplink.ts";

/**
 * Signed self-update and runtime integrity verification.
 *
 * Order of checks during an update (never runs an unverified download, even for a moment):
 *   0. Every update needs a trusted browser's signed approval of exactly this release.
 *   1. Verify the Ed25519 signature, expiry, and monotonic `releaseSeq` (anti-rollback / anti-replay).
 *   2. Download binary to `.new[.exe]`.
 *   3. Verify downloaded file's SHA-256 hash against signed manifest.
 *   4. Verify downloaded file's exact byte size against signed manifest.
 *   5. Run self-check (`<new> version`), back up the previous binary (`.prev[.exe]`) for recovery, and swap atomically.
 */
export type Release = {
  version: string;
  protocol: number;
  minDaemonProtocol: number;
  platforms: Record<string, { sha256: string; size: number }>;
  signed?: SignedRelease;
};

type ReleaseState = { version: string; releaseSeq: number; sha256: string; size: number; keyId?: string; keys?: ReleasePublicKey[] };
const stateFile = () => join(configDir(), "release-state.json");
const releaseSigFile = () => join(configDir(), "release.sig.json");

let cachedExeSha256: string | undefined;
/**
 * Collect build integrity proof for `/ws/device` (`hello`): the running binary's SHA-256 checksum
 * and any saved signed release manifest (`release.sig.json`). Source runs (`isDev`) omit the checksum.
 */
export function getDaemonReleaseProof(): { exeSha256?: string; signed?: SignedRelease } {
  if (isDev) return {};
  if (!cachedExeSha256 && existsSync(bootExePath)) {
    try {
      cachedExeSha256 = new Bun.CryptoHasher("sha256").update(readFileSync(bootExePath)).digest("hex");
    } catch {}
  }
  let signed: SignedRelease | undefined;
  try {
    const j = JSON.parse(readFileSync(releaseSigFile(), "utf8"));
    if (j && typeof j === "object" && j.manifest && typeof j.sigHex === "string") signed = j as SignedRelease;
  } catch {}
  return {
    ...(cachedExeSha256 ? { exeSha256: cachedExeSha256 } : {}),
    ...(signed ? { signed } : {}),
  };
}

export function readReleaseState(): ReleaseState | null {
  try {
    const j = JSON.parse(readFileSync(stateFile(), "utf8"));
    return j && typeof j === "object" && typeof j.version === "string" && Number.isSafeInteger(j.releaseSeq) ? (j as ReleaseState) : null;
  } catch {
    return null;
  }
}

function writeReleaseState(s: ReleaseState) {
  const f = stateFile(), tmp = f + ".tmp";
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, f);
  try { chmodSync(f, 0o600); } catch {}
}

function reportUpdateEvent(logger: Logger | undefined, event: string, title: string, body: string, level: "info" | "warn" | "error") {
  try {
    sendNotice({ ws: "system", kind: "notify", level, title, body });
  } catch {}
  void request("device.audit", { event, detail: body.slice(0, 200) }).catch(() => {});
  if (level === "error") logger?.error(body);
  else if (level === "warn") logger?.warn(body);
  else logger?.info(body);
}

/**
 * Execution safety checks at daemon start:
 *   - Refuses running as root (uid 0) or Windows SYSTEM.
 *   - Refuses starting if the install folder or binary is group/world-writable on POSIX.
 *   - Hygiene check: compares the running installed binary's hash/size against `release-state.json` if recorded.
 */
/** LocalSystem, LocalService and NetworkService: well-known SIDs, the same in every language (their names are not). */
export const isServiceAccountSid = (sid: string) => /^S-1-5-(18|19|20)$/i.test(sid.trim());

/**
 * The SID of the account this process really runs as, from its token (whoami.exe in System32), or null when it cannot be read.
 * Not os.userInfo(): under Bun on Windows that returns the USERNAME environment variable, which any parent process can set.
 */
function windowsAccountSid(): string | null {
  try {
    const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "whoami.exe");
    const r = Bun.spawnSync([exe, "/user", "/fo", "csv", "/nh"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    if (r.exitCode !== 0) return null;
    return new TextDecoder().decode(r.stdout).trim().match(/"(S-1-[0-9-]+)"\s*$/)?.[1] ?? null;
  } catch { return null; }
}

export function assertSafeExecution(logger?: Logger): void {
  if (platform() !== "win32" && process.getuid?.() === 0) {
    throw new Error("refusing to run daemon as root (uid 0); run as your normal user account.");
  }
  if (platform() === "win32") {
    const sid = windowsAccountSid();
    if (sid && isServiceAccountSid(sid)) throw new Error("refusing to run daemon as NT AUTHORITY\\SYSTEM (or another service account); run as your normal user account.");
  }
  if (isInstalledBinary()) {
    const exe = exePath();
    if (platform() !== "win32") {
      try {
        const dirMode = statSync(dirname(exe)).mode & 0o777;
        const binMode = statSync(exe).mode & 0o777;
        if ((dirMode & 0o022) !== 0) throw new Error(`unsafe install folder permissions (${dirMode.toString(8)}); run chmod 700 "${dirname(exe)}"`);
        if ((binMode & 0o022) !== 0) throw new Error(`unsafe binary permissions (${binMode.toString(8)}); run chmod 700 "${exe}"`);
      } catch (e) {
        if (e instanceof Error && e.message.includes("unsafe ")) throw e;
      }
    }
    const st = readReleaseState();
    if (st && st.version === DAEMON_VERSION && st.sha256 && existsSync(exe)) {
      try {
        const buf = readFileSync(exe);
        const got = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
        if (buf.length !== st.size || got !== st.sha256) {
          const msg = `startup integrity mismatch on ${exe} (expected v${st.version} ${st.sha256.slice(0, 12)}…, got ${got.slice(0, 12)}…); update may be corrupt or tampered with`;
          logger?.error(msg);
          patchStatus({ lastError: msg });
        }
      } catch {}
    }
  }
}

export async function fetchRelease(cfg: Config): Promise<Release> {
  const r = await fetch(`${cfg.server}/api/device/release`, {
    headers: { authorization: `Bearer ${cfg.deviceId}.${cfg.secret}`, "x-doroko-protocol": String(PROTOCOL_VERSION) },
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 401) throw new Error("the server does not recognise this device");
  if (!r.ok) {
    let reason = "";
    try { const errBody = (await r.json()) as { error?: unknown }; if (typeof errBody?.error === "string") reason = errBody.error; } catch {}
    throw new Error(reason ? `the server answered ${r.status} (${reason})` : `the server answered ${r.status}`);
  }
  const j = (await r.json()) as Release;
  if (typeof j?.version !== "string" || !/^[0-9A-Za-z.+-]{1,32}$/.test(j.version) || typeof j.platforms !== "object" || !j.platforms) throw new Error("unexpected release data from the server");
  return { ...j, protocol: Number.isSafeInteger(j.protocol) ? j.protocol : 1, minDaemonProtocol: Number.isSafeInteger(j.minDaemonProtocol) ? j.minDaemonProtocol : 1 };
}

export type UpdateCheck = { current: string; latest: string; protocol: number; serverProtocol: number; state: Freshness; platform: string | null; available: boolean };
export async function checkUpdate(cfg: Config): Promise<UpdateCheck & { release: Release }> {
  const release = await fetchRelease(cfg);
  const key = platformKey(platform(), arch(), builtLibc());
  const state = freshness(DAEMON_VERSION, release.version, PROTOCOL_VERSION, release.protocol);
  return { current: DAEMON_VERSION, latest: release.version, protocol: PROTOCOL_VERSION, serverProtocol: release.protocol, state, platform: key, available: state === "outdated" && !!key && !!release.platforms[key], release };
}

const exePath = () => installedExe();
const backupExePath = () => {
  const exe = exePath();
  return platform() === "win32" ? exe.replace(/\.exe$/i, "") + ".prev.exe" : exe + ".prev";
};

/**
 * Streams `url` to `dest`. Gives up if no data arrives for `stallMs` (a dead connection must not wedge the updater),
 * or if the whole transfer takes longer than `totalMs`. Logs progress roughly every 20%.
 */
export async function downloadTo(url: string, dest: string, opts: { size?: number; stallMs?: number; totalMs?: number; log?: (m: string) => void } = {}) {
  const { size = 0, stallMs = 30_000, totalMs = 15 * 60_000, log = () => {} } = opts;
  const ctl = new AbortController();
  let stall: ReturnType<typeof setTimeout> | undefined;
  const arm = () => { clearTimeout(stall); stall = setTimeout(() => ctl.abort(new Error(`download stalled (no data for ${Math.round(stallMs / 1000)}s)`)), stallMs); };
  const total = setTimeout(() => ctl.abort(new Error("download took too long")), totalMs);
  arm();
  try {
    const res = await fetch(url, { redirect: "error", signal: ctl.signal });
    if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
    const fd = openSync(dest, "w", 0o700); // plain fd: closed deterministically (Windows will not run an exe that is still open)
    let got = 0, nextPct = 20;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        arm();
        writeSync(fd, chunk);
        got += chunk.length;
        if (size && (got / size) * 100 >= nextPct) { log(`downloaded ${Math.min(100, Math.round((got / size) * 100))}%`); nextPct += 20; }
      }
    } finally { closeSync(fd); }
    return got;
  } catch (e) {
    rmSync(dest, { force: true });
    throw ctl.signal.aborted && ctl.signal.reason instanceof Error ? ctl.signal.reason : e;
  } finally { clearTimeout(stall); clearTimeout(total); }
}

/** Verify release signature before downloading any executable. */
export function verifyReleaseManifest(release: Release) {
  if (!release.signed) throw new Error("server release lacks an Ed25519 signature");
  const state = readReleaseState();
  const m = verifySignedRelease(release.signed, {
    keys: trustedReleaseKeys(state?.keys),
    minSeq: state?.releaseSeq,
  });
  if (m.version !== release.version || m.protocol !== release.protocol) {
    throw new Error("signed manifest version/protocol disagrees with server release metadata");
  }
  return { seq: m.releaseSeq, keyId: release.signed.keyId, keys: m.keys, platforms: m.platforms };
}

type UpdateAuthority = { approval: unknown; cliRequest?: string };
export function authorizeRelease(release: Release, by: UpdateAuthority) {
  const verified = verifyReleaseManifest(release);
  requireUpdateApproval(by.approval, release.signed!, by.cliRequest);
  return verified;
}

/** Keep the request alive only while this command is waiting. The daemon may be stopped or refused by the server. */
export async function requestCliApproval(cfg: Config, chk: UpdateCheck & { release: Release }, log: (msg: string) => void): Promise<UpdateAuthority> {
  if (isDev || !isInstalledBinary()) throw new Error("only the installed copy of doroko can update itself");
  if (!pinned()) throw new Error(NOT_AUTHORIZED);
  const verified = verifyReleaseManifest(chk.release);
  if (!chk.platform || !verified.platforms[chk.platform]) throw new Error(`the server has no build for ${platform()}/${arch()}`);
  const cliRequest = crypto.randomUUID();
  const body = JSON.stringify({ cliRequest, release: releaseHash(chk.release.signed!) });
  const until = Date.now() + 10 * 60_000;
  let announced = false;
  while (Date.now() < until) {
    const res = await fetch(`${cfg.server}/api/device/update-request`, {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${cfg.deviceId}.${cfg.secret}`, "content-type": "application/json" },
    });
    const data = await res.json().catch(() => null) as { error?: string; pending?: boolean; approval?: unknown } | null;
    if (!res.ok) throw new Error(data?.error || `could not request update approval (HTTP ${res.status})`);
    if (Date.now() >= until) break;
    if (data?.approval) {
      // Verify against the original offer here. applyUpdate checks the actual release again before download.
      const by = { approval: data.approval, cliRequest };
      authorizeRelease(chk.release, by);
      return by;
    }
    if (data?.pending !== true) throw new Error("unexpected update approval response");
    if (!announced) {
      log(`Approve v${chk.latest} (request ${cliRequest.slice(0, 8)}) in a trusted browser:\n  ${cfg.server}/#/d/${cfg.deviceId}`);
      log("Waiting up to 10 minutes. Press Ctrl+C to cancel.");
      announced = true;
    }
    await Bun.sleep(3000);
  }
  throw new Error("update approval timed out. Run doroko update to request it again.");
}

/** Download, verify (signature -> hash -> size -> self-check), back up current binary, and swap. Does NOT restart. */
export async function applyUpdate(cfg: Config, opts: { by: UpdateAuthority; force?: boolean; log?: (m: string) => void; logger?: Logger }): Promise<{ from: string; to: string } | null> {
  const log = opts.log ?? (() => {});
  if (isDev) throw new Error("running from source; update with git instead");
  if (!isInstalledBinary()) throw new Error("this is not the installed copy of doroko, so it cannot replace itself");
  const chk = await checkUpdate(cfg);
  if (!chk.platform || !chk.release.platforms[chk.platform]) throw new Error(`the server has no build for ${platform()}/${arch()}`);
  if (!opts.force && cmpVersion(chk.latest, DAEMON_VERSION) <= 0) return null;

  // Step 1: verify the approval, Ed25519 signature, expiry & anti-rollback releaseSeq before downloading bytes
  let verified: ReturnType<typeof verifyReleaseManifest>;
  try {
    verified = authorizeRelease(chk.release, opts.by);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    reportUpdateEvent(opts.logger, "update_signature_failed", "Daemon update refused", msg, "error");
    throw e;
  }
  const asset = verified.platforms[chk.platform];
  if (!asset) throw new Error("signed release has no build for this platform");
  if (verified.keyId) log(`signature verified (${verified.keyId}, seq ${verified.seq})`);

  const exe = exePath(), next = platform() === "win32" ? exe.replace(/\.exe$/i, "") + ".new.exe" : exe + ".new";
  const old = `${exe}.old-${Date.now()}`, prev = backupExePath();
  rmSync(next, { force: true });
  log(`downloading ${chk.latest} for ${chk.platform} (${(asset.size / 1048576).toFixed(0)} MB)`);
  await downloadTo(`${cfg.server}/dl/${chk.platform}`, next, { size: asset.size, log });

  // Step 2: verify SHA-256 hash
  const buf = readFileSync(next);
  const got = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
  if (got !== asset.sha256) {
    rmSync(next, { force: true });
    const msg = "checksum mismatch: the download is corrupt or was tampered with; not installing";
    reportUpdateEvent(opts.logger, "update_signature_failed", "Daemon update checksum failed", msg, "error");
    throw new Error(msg);
  }
  log("checksum verified");

  // Step 3: verify exact byte size
  if (buf.length !== asset.size) {
    rmSync(next, { force: true });
    const msg = `size mismatch (expected ${asset.size} bytes, got ${buf.length}); not installing`;
    reportUpdateEvent(opts.logger, "update_signature_failed", "Daemon update size failed", msg, "error");
    throw new Error(msg);
  }
  log("size verified");

  try { chmodSync(next, 0o700); } catch {}
  if (platform() === "darwin") Bun.spawnSync(["xattr", "-d", "com.apple.quarantine", next], { stdout: "ignore", stderr: "ignore" });

  // Step 4: prove the new binary runs and reports the advertised version
  log("running a self-check on the new binary");
  let probe: ReturnType<typeof Bun.spawnSync> | null = null, probeErr: unknown = null;
  for (let i = 0; i < 12 && !probe; i++) {
    try { probe = Bun.spawnSync([next, "version"], { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, timeout: 20_000 }); }
    catch (e) { probeErr = e; await Bun.sleep(500); }
  }
  if (!probe) { rmSync(next, { force: true }); throw new Error(`could not run the downloaded binary: ${probeErr instanceof Error ? probeErr.message : probeErr}`); }
  const reported = probe.stdout?.toString().trim() ?? "";
  if (probe.exitCode !== 0 || reported !== chk.latest) {
    rmSync(next, { force: true });
    throw new Error(`the downloaded binary failed its self-check (reported "${reported.slice(0, 40)}", expected ${chk.latest}); not installing`);
  }

  // Keep the previous binary for recovery if the swap fails
  try {
    if (existsSync(exe)) {
      const prevTmp = prev + ".tmp";
      copyFileSync(exe, prevTmp);
      try { chmodSync(prevTmp, 0o700); } catch {}
      renameSync(prevTmp, prev);
    }
  } catch {}

  log("self-check passed; swapping the binary");
  if (platform() === "win32") {
    renameSync(exe, old);
    try { renameSync(next, exe); } catch (e) { renameSync(old, exe); throw e; }
  } else {
    try { renameSync(next, exe); } catch (e) { if (existsSync(prev)) try { copyFileSync(prev, exe); } catch {} throw e; }
  }

  const prevState = readReleaseState();
  if (verified.keys && JSON.stringify(prevState?.keys ?? []) !== JSON.stringify(verified.keys)) {
    reportUpdateEvent(opts.logger, "release_key_changed", "Release signing keys updated", `Accepted new release keyring via signed v${chk.latest}`, "warn");
  }
  writeReleaseState({
    version: chk.latest,
    releaseSeq: verified.seq,
    sha256: asset.sha256,
    size: asset.size,
    ...(verified.keyId ? { keyId: verified.keyId } : {}),
    ...(verified.keys ? { keys: verified.keys } : {}),
  });
  try {
    const f = releaseSigFile(), tmp = f + ".tmp";
    writeFileSync(tmp, JSON.stringify(chk.release.signed, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, f);
    try { chmodSync(f, 0o600); } catch {}
  } catch {}
  reportUpdateEvent(opts.logger, "update_success", "Daemon updated", `Updated to v${chk.latest} (was ${DAEMON_VERSION})`, "info");
  log(`installed ${chk.latest} (was ${DAEMON_VERSION})`);
  return { from: DAEMON_VERSION, to: chk.latest };
}

/** Removes leftover `.old-*` binaries cleaned after a Windows swap. Keeps the `.prev` backup intact. */
export function cleanupOldBinary() {
  try {
    if (!isInstalledBinary()) return;
    const exe = exePath(), dir = dirname(exe), prefix = basename(exe) + ".old";
    for (const f of readdirSync(dir)) if (f.startsWith(prefix)) { try { rmSync(join(dir, f), { force: true }); } catch {} }
  } catch {}
}

let busy = false;
export const updateInProgress = () => busy;
/** Daemon-side: update, then restart the process (exit 75 under a supervisor, or re-launch if unsupervised). */
export async function updateAndRestart(logger: Logger, cfg: Config, reason: string, by: UpdateAuthority, force = false) {
  if (busy) { logger.warn(`update: ignoring request (${reason}); an update is already in progress`); return; }
  busy = true;
  try {
    logger.info(`update: starting (${reason})`);
    patchStatus({ state: "updating", lastError: "" });
    const r = await applyUpdate(cfg, { by, force, logger, log: (m) => logger.info("update: " + m) });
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
