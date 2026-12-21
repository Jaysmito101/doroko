import { mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { hostname, platform, arch } from "node:os";
import { join } from "node:path";
import { HEARTBEAT_MS, parseServerMsg, type DesktopDeviceMsg, type TerminalDeviceMsg } from "../shared/protocol.ts";
import { DAEMON_VERSION, MIN_PEER_PROTOCOL, PROTOCOL_VERSION, cmpVersion, protocolOk } from "../shared/version.ts";
import { checkServer, enrolled, loadConfig, type Config } from "./config.ts";
import { machineHash } from "./hwid.ts";
import * as peerruntime from "./peerruntime.ts";
import { closeAllBrowsers } from "./browser.ts";
import { sweepLeftovers } from "./browsercdp.ts";
import { fingerprint } from "./identity.ts";
import { TunnelManager, addTunnel, loadTunnels, readTunnelState, removeTunnel, setManager } from "./tunnel.ts";
import { exposePort, unexposePort } from "./policycli.ts";
import { tunnelPolicy } from "./policy.ts";
import { Logger, clearLogFiles, readLogEntries } from "./log.ts";
import { configDir, configPath } from "./paths.ts";
import { updatePolicy } from "./policy.ts";
import { runDoctor } from "./doctor.ts";
import { KEYS, allowPath, denyPath, describePolicy, disallowPath, getKey, listAllowed, resetPolicy, setAgents, setFiles, setKey, setOwner, setUpdates, undenyPath } from "./policycli.ts";
import { handleRpc } from "./rpc.ts";
import { installedExe, isInstalledBinary, restartProcess, serviceInstalled, startDaemon, stopDaemon, uninstall } from "./service.ts";
import { applyUpdate, assertSafeExecution, checkUpdate, cleanupOldBinary, getDaemonReleaseProof, rollbackUpdate, updateAndRestart } from "./update.ts";
import { initStatus, patchStatus, readStatus, runningDaemon, type DaemonStatus } from "./status.ts";
import * as continuous from "./continuous.ts";
import * as terminal from "./terminal.ts";
import * as desktop from "./desktop.ts";
import * as e2e from "./e2e.ts";
import * as p2p from "./p2p.ts";
import * as uplink from "./uplink.ts";
import { migrateLocalSchedules } from "./bridge/legacyschedules.ts";

export const VERSION = DAEMON_VERSION;

/** Trust the account from DOROKO_ACCOUNT and print the pairing code to enter in the dashboard. */
async function trustFromInstall() {
  const code = process.env.DOROKO_ACCOUNT;
  if (!code) return;
  const t = (await import("./account.ts")).trust(code);
  console.log(`\nAccount key ${t.fingerprint}\nEnter this pairing code in the dashboard:\n\n     ${t.pairing}\n`);
}

async function enroll(serverArg: string) {
  const server = checkServer(serverArg).origin;
  const tok = process.env.DOROKO_TOKEN; // via env, never argv (argv is visible to other local users)
  if (!tok) throw new Error("DOROKO_TOKEN not set");
  // Already set up for this server: prove that identity, so the server keeps this device instead of adding a duplicate.
  // (A different server, or a broken config, is a fresh enrollment.) The machine hash lets it find this machine's device even
  // when the config was lost. An older server ignores both and simply adds a device, as before.
  let prev: Config | null = null;
  try { if (enrolled()) { const c = loadConfig(); if (new URL(c.server).origin === server) prev = c; } } catch {}
  const hw = machineHash(server);
  const res = await fetch(`${server}/api/enroll/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(prev ? { authorization: `Bearer ${prev.deviceId}.${prev.secret}` } : {}) },
    body: JSON.stringify({ token: tok, name: hostname().slice(0, 64) || "device", os: platform(), arch: arch(), ...(hw ? { hw } : {}) }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`enrollment rejected (${res.status})`);
  const r = (await res.json()) as { deviceId?: unknown; secret?: unknown; kept?: unknown; renewed?: unknown };
  const ID = /^[A-Za-z0-9_-]{1,64}$/, SECRET = /^[A-Za-z0-9_-]{20,100}$/;
  rmSync(join(configDir(), "status.json"), { force: true }); // the server accepted this machine: clear any old "removed" marker
  if (r.kept === true) {
    if (!prev || r.deviceId !== prev.deviceId) throw new Error("the server answered for a different device; nothing was changed");
    console.log(`already enrolled with ${server}: kept this device (no duplicate added)`);
    await trustFromInstall();
    return;
  }
  if (typeof r.deviceId !== "string" || !ID.test(r.deviceId) || typeof r.secret !== "string" || !SECRET.test(r.secret)) throw new Error("the server sent an invalid enrollment");
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), JSON.stringify({ server, deviceId: r.deviceId, secret: r.secret } satisfies Config), { mode: 0o600 });
  try { chmodSync(configPath(), 0o600); } catch {}
  console.log(r.renewed === true ? `enrolled with ${server}: renewed this machine's existing device (no duplicate added)` : "enrolled with " + server);
  await trustFromInstall();
}

// After this many failed connection attempts in a row the process restarts itself. In the field a long-running
// process kept failing instantly (code 1006) for 10+ minutes while a freshly started copy of the same binary
// connected in 200ms, so a clean process is the most reliable recovery.
const RECYCLE_AFTER_FAILURES = 4;
const REMOVED_MSG = "This device was removed from the server, so its access no longer works. Run `doroko uninstall` to clean up, or generate a new install command in the dashboard to enroll again.";

const recycle = restartProcess;

// ---------------- the daemon (foreground; started by the OS service or `doroko start`) ----------------
function run() {
  const cfg = loadConfig();
  const wsUrl = cfg.server.replace(/^http/, "ws") + "/ws/device";
  const logger = new Logger(configDir());
  assertSafeExecution(logger);
  peerruntime.init(logger);
  sweepLeftovers(); // a browser left behind by an earlier crash
  const tunnels = new TunnelManager({ node: () => peerruntime.node(), logger });
  setManager(tunnels); // the dashboard lists and closes them through this
  tunnels.start(); // local ports that lead to other devices (doroko tunnel add ...)
  logger.info(`encryption key for channels to your other devices: ${fingerprint(peerruntime.identity().publicHex)} (doroko fingerprint)`);
  continuous.recover(logger);
  void import("./schedule.ts").then((s) => s.start(logger)); // this device's own calendar and agent queue
  let attempt = 0;
  let ws: WebSocket | null = null;
  let inflightAt = 0;

  const setStatus = patchStatus;
  initStatus({ pid: process.pid, version: VERSION, state: "starting", startedAt: Date.now(), since: Date.now(), updatedAt: 0, lastError: "", attempt: 0, nextRetryAt: 0, serverVersion: "", serverProtocol: 0, latest: "" });
  cleanupOldBinary(); // leftover from a Windows self-update
  setInterval(() => setStatus({}), 30_000); // freshness heartbeat for `status`

  // Last-resort crash handling: record the reason, then exit non-zero so the OS supervisor restarts us.
  const die = (what: string) => (e: unknown) => { logger.error(`${what}: ${e instanceof Error ? e.stack : e}`); setTimeout(() => process.exit(1), 100); };
  process.on("uncaughtException", die("uncaughtException"));
  process.on("unhandledRejection", die("unhandledRejection"));
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => { logger.info(`received ${sig}, shutting down`); setStatus({ state: "stopping" }); setTimeout(() => process.exit(0), 100); });

  const flush = () => {
    if (!ws || ws.readyState !== 1) return;
    if (inflightAt && Date.now() - inflightAt < 10_000) return; // wait for ack (resend after 10s)
    const batch = logger.nextBatch();
    if (!batch.length) return;
    inflightAt = Date.now();
    ws.send(JSON.stringify({ t: "logs", entries: batch }));
  };
  // Coalesce uploads: a burst of activity (many dashboard actions in a second) becomes a few batches, not one per line.
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  logger.onEntry = () => { if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = undefined; flush(); }, 300); };
  setInterval(flush, 2000);

  logger.info(`daemon ${VERSION} starting (${platform()}/${arch()}), pid ${process.pid}, server ${cfg.server}`);

  /** True only if the server answers 401 for our credentials (anything else, e.g. network errors, is not proof). */
  const serverForgotUs = async () => {
    try {
      const r = await fetch(`${cfg.server}/api/device/whoami`, {
        headers: { authorization: `Bearer ${cfg.deviceId}.${cfg.secret}` }, redirect: "error", signal: AbortSignal.timeout(8000),
      });
      return r.status === 401;
    } catch { return false; }
  };
  const removedFromServer = () => {
    logger.warn("the server no longer recognises this device (removed or revoked); stopping. Run `doroko uninstall` to clean up.");
    setStatus({ state: "revoked", lastError: REMOVED_MSG, nextRetryAt: 0 });
    setTimeout(() => process.exit(0), 300); // exit 0: no supervisor restarts a device the server has removed
  };

  const connect = () => {
    setStatus({ state: "connecting", nextRetryAt: 0 });
    const sock = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${cfg.deviceId}.${cfg.secret}` } } as any);
    ws = sock;
    let beat: ReturnType<typeof setInterval> | undefined;
    let errMsg = "";
    let welcomed = false;
    const backpressureClosed = new Set<string>();
    const sendTerminal = (message: TerminalDeviceMsg) => {
      if (sock.readyState !== 1 || backpressureClosed.has(message.session)) return;
      if (message.event === "data" && sock.bufferedAmount > 1_000_000) {
        backpressureClosed.add(message.session);
        terminal.handleMessage(logger, { t: "terminal", session: message.session, action: "close" }, sendTerminal);
        sock.send(JSON.stringify({ t: "terminal", session: message.session, event: "error", message: "Shell output exceeded the live connection buffer limit; the session was closed." }));
        return;
      }
      sock.send(JSON.stringify(message));
      if (message.event === "exit" || message.event === "error") backpressureClosed.delete(message.session);
    };
    const sendDesktop = (message: DesktopDeviceMsg) => {
      if (sock.readyState === 1) sock.send(JSON.stringify(message));
    };
    sock.onopen = () => {
      inflightAt = 0;
      sock.send(JSON.stringify({ t: "hello", version: VERSION, protocol: PROTOCOL_VERSION, hostname: hostname().slice(0, 128), os: platform(), arch: arch(), idpk: peerruntime.identity().publicHex, ...getDaemonReleaseProof() }));
      beat = setInterval(() => sock.readyState === 1 && sock.send(JSON.stringify({ t: "beat" })), HEARTBEAT_MS);
    };
    sock.onmessage = (ev) => {
      const m = parseServerMsg(ev.data);
      if (!m) return;
      if (m.t === "welcome") {
        welcomed = true; attempt = 0;
        if (!protocolOk(m.protocol, MIN_PEER_PROTOCOL)) { // the SERVER is too old for this daemon
          const msg = `the server is too old for this daemon (server protocol ${m.protocol}, need ${MIN_PEER_PROTOCOL}+). Ask the server admin to update it.`;
          logger.warn(msg); setStatus({ state: "disconnected", lastError: msg, serverVersion: m.version, serverProtocol: m.protocol, latest: m.latest });
          sock.close(1000, "server too old"); return;
        }
        setStatus({ state: "connected", lastError: "", attempt: 0, serverVersion: m.version, serverProtocol: m.protocol, latest: m.latest });
        logger.info(`connected (server ${m.version || "unknown version"}, protocol ${m.protocol})`);
        if (m.protocol < PROTOCOL_VERSION) logger.warn(`the server is older than this daemon (protocol ${m.protocol} < ${PROTOCOL_VERSION}); some features may be unavailable until the server is updated`);
        logger.resync(m.lastSeq); inflightAt = 0; flush();
        // inbox notices are protocol 17: an older server would hang up on a message it does not know
        // what the daemon sends on its own (inbox notices, job reports, calendar requests) goes only to a server that understands it
        uplink.connect({ protocol: m.protocol, send: (msg) => { if (sock.readyState === 1) sock.send(JSON.stringify(msg)); else throw new Error("offline"); } });
        if (m.protocol >= 19) void migrateLocalSchedules(logger);
        if (m.latest && cmpVersion(m.latest, VERSION) > 0) {
          logger.info(`update available: ${VERSION} -> ${m.latest}`);
          if (updatePolicy().auto) void updateAndRestart(logger, cfg, "automatic update");
        }
      }
      else if (m.t === "incompatible") { // the server refuses us until we update (too old or unsigned)
        const base = m.reason || `the server requires a newer daemon (protocol ${m.minProtocol}+, this one is ${PROTOCOL_VERSION})`;
        const msg = `${base}${m.latest ? `; latest is ${m.latest}` : ""}. Run \`doroko update\`.`;
        logger.warn(msg); setStatus({ state: "disconnected", lastError: msg, latest: m.latest });
        // only update when the server really offers something newer; otherwise (server misconfigured) we would loop on downloads
        if (updatePolicy().allowRemote && m.latest && cmpVersion(m.latest, VERSION) > 0) void updateAndRestart(logger, cfg, m.reason || "the server requires a newer daemon");
      }
      else if (m.t === "ack") { logger.ack(m.seq); inflightAt = 0; flush(); }
      else if (m.t === "res") uplink.onResponse(m);
      else if (m.t === "pf") peerruntime.node().handleFrame(m.from, m.env); // a sealed stream frame (tunnels) from another of this account's devices
      else if (m.t === "watch") { /* what tabs watch now comes over their own direct channels (daemon/rtcrpc.ts): the server takes no part */ }
      else if (m.t === "terminal") terminal.handleMessage(logger, m, sendTerminal);
      else if (m.t === "desktop") { /* remote desktop starts over the dashboard's direct channel (desktop.start): never from the server */ }
      else if (m.t === "rpc") {
        handleRpc(logger, m.method, m.params).then((r) => {
          if (sock.readyState === 1) sock.send(JSON.stringify({ t: "rpc_res", id: m.id, ...r }));
        });
      }
    };
    sock.onclose = (ev) => {
      clearInterval(beat);
      uplink.connect(null);
      // What runs over WebRTC stays up without the server: dashboard channels and their watches (daemon/rtcrpc.ts), remote shells,
      // remote desktop video, channels between devices and direct file transfers. Each ends on its own when its peer goes away.
      closeAllBrowsers(); // the remote browser's input and page state still travel through the server connection
      e2e.closeAll();     // only the setup sessions the server relayed: a new channel is set up through the server anyway
      if (ws === sock) ws = null;
      if (ev.code === 4001) return removedFromServer(); // removed in the dashboard while connected
      if (ev.code === 4002) { // the server refuses this (too old) daemon: keep the explanation set by the "incompatible" message, retry slowly
        logger.warn("the server refused this daemon as too old; retrying in 60s");
        setStatus({ state: "disconnected", nextRetryAt: Date.now() + 60_000 });
        setTimeout(connect, 60_000);
        return;
      }
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6)) * (0.5 + Math.random() / 2);
      const why = errMsg || `closed (code ${ev.code}${ev.reason ? ": " + String(ev.reason).slice(0, 80) : ""})`;
      void (async () => {
        // A failed upgrade can't say why. If the server deleted this device (force-removed while we were offline),
        // retrying forever is pointless: record that clearly and stop.
        if (!welcomed && (await serverForgotUs())) return removedFromServer();
        if (attempt > RECYCLE_AFTER_FAILURES) {
          logger.warn(`disconnected: ${why}; ${attempt} attempts failed in a row, restarting the process for a clean network state`);
          setStatus({ state: "disconnected", lastError: why, attempt, nextRetryAt: Date.now() + 60_000 });
          return recycle();
        }
        logger.warn(`disconnected: ${why}; retry in ${Math.round(delay / 1000)}s`);
        setStatus({ state: "disconnected", lastError: why, attempt, nextRetryAt: Date.now() + delay });
        setTimeout(connect, delay);
      })();
    };
    sock.onerror = (ev: any) => { errMsg = String(ev?.message ?? ev?.error?.message ?? "connection failed").slice(0, 160); }; // onclose handles reconnect
  };
  connect();
}

// ---------------- CLI ----------------
const ago = (ms: number) => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };

async function probeServer(server: string): Promise<string> {
  try {
    const r = await fetch(server, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(6000) });
    return `reachable (HTTP ${r.status})`;
  } catch (e) { return `UNREACHABLE (${e instanceof Error ? e.message : e})`; }
}

function describe(st: DaemonStatus | null): string {
  if (st?.state === "revoked") return "REMOVED from the server (access revoked)";
  if (!st) return "not running";
  if (st.state === "connected") return `connected for ${ago(st.since)}`;
  if (st.state === "connecting") return "connecting...";
  if (st.state === "starting") return "starting...";
  if (st.state === "stopping") return "stopping";
  return `disconnected ${ago(st.since)} ago, retrying${st.nextRetryAt > Date.now() ? ` in ${Math.ceil((st.nextRetryAt - Date.now()) / 1000)}s` : ""} (attempt ${st.attempt})`;
}

async function status(opts: { wait: number; json: boolean }): Promise<number> {
  if (!enrolled()) { console.log("Doroko is not enrolled on this machine. Generate an install command in the dashboard."); return 1; }
  const cfg = loadConfig();
  const persistedRevoked = () => (readStatus()?.state === "revoked" ? readStatus() : null);
  let st = runningDaemon() ?? persistedRevoked();
  if (opts.wait > 0) {
    const t0 = Date.now(); let last = "";
    while (Date.now() - t0 < opts.wait * 1000) {
      st = runningDaemon() ?? persistedRevoked();
      const d = describe(st);
      if (d !== last) { console.log("  " + d); last = d; }
      if (st?.state === "connected" || st?.state === "revoked") break;
      await Bun.sleep(1000);
    }
  }
  const connected = st?.state === "connected";
  const revoked = st?.state === "revoked";
  if (opts.json) { console.log(JSON.stringify({ version: VERSION, protocol: PROTOCOL_VERSION, serverVersion: st?.serverVersion ?? "", serverProtocol: st?.serverProtocol ?? 0, latest: st?.latest ?? "", running: !!st && !revoked, state: st?.state ?? "stopped", lastError: st?.lastError ?? "", server: cfg.server, deviceId: cfg.deviceId })); return connected ? 0 : revoked ? 3 : 2; }
  console.log(`Doroko ${VERSION}`);
  console.log(`  Daemon   ${st && !revoked ? `running (pid ${st.pid}, up ${ago(st.startedAt)})` : revoked ? "stopped (the server removed this device)" : "NOT RUNNING"}${serviceInstalled() ? "" : isInstalledBinary() ? "  [no system service installed]" : ""}`);
  console.log(`  Link     ${describe(st)}`);
  const srvInfo = st?.serverVersion ? ` (v${st.serverVersion}, protocol ${st.serverProtocol})` : "";
  console.log(`  Version  ${VERSION} (protocol ${PROTOCOL_VERSION})${st?.latest && cmpVersion(st.latest, VERSION) > 0 ? `   UPDATE AVAILABLE: ${st.latest}, run \`doroko update\`` : ""}`);
  console.log(`  Server   ${cfg.server}${srvInfo}`);
  if (st?.serverProtocol && st.serverProtocol < PROTOCOL_VERSION) console.log(`  Notice   the server is older than this daemon (protocol ${st.serverProtocol} < ${PROTOCOL_VERSION}); ask the admin to update the server`);
  if (!connected && !revoked) console.log(`  Reach    ${await probeServer(cfg.server)}`);
  if (st?.lastError) console.log(`  Problem  ${st.lastError}`);
  console.log(`  Device   ${cfg.deviceId}`);
  console.log(`  Data     ${configDir()}`);
  if (revoked) console.log("\nThis machine is no longer connected to the dashboard.\n  Clean up:   doroko uninstall\n  Or enroll again with a new install command from the dashboard.");
  else if (!connected) console.log(`\nSee what happened:  doroko logs${st ? "" : "\nStart it:            doroko start"}`);
  return connected ? 0 : revoked ? 3 : 2;
}

async function logs(args: string[]) {
  if (args.includes("--clear")) {
    const n = readLogEntries(configDir()).length;
    if (n <= 1) { console.log("the log is already empty"); return; }
    if (!args.includes("--yes") && !confirm(`Delete ${n - 1} entries from this device's log file? (The newest is kept so numbering continues. The server's copy is separate: clear it from the dashboard.)`)) { console.log("cancelled"); return; }
    const r = clearLogFiles(configDir());
    console.log(`cleared ${r.removed} entries from the local log`);
    return;
  }
  const follow = args.includes("-f") || args.includes("--follow");
  const ni = args.findIndex((a) => a === "-n" || a === "--lines");
  const n = Math.max(1, Math.min(2000, Number(args[ni + 1]) || 40));
  const fmt = (e: { ts: number; level: string; msg: string }) => `${new Date(e.ts).toLocaleString()}  ${e.level.toUpperCase().padEnd(5)} ${e.msg}`;
  const all = readLogEntries(configDir());
  if (!all.length) console.log("(no log entries yet)");
  for (const e of all.slice(-n)) console.log(fmt(e));
  if (!follow) return;
  let seq = all.at(-1)?.seq ?? 0;
  for (;;) { // runs until Ctrl+C
    await Bun.sleep(700);
    for (const e of readLogEntries(configDir()).filter((x) => x.seq > seq)) { console.log(fmt(e)); seq = e.seq; }
  }
}

async function updateCmd(args: string[]): Promise<number> {
  if (args.includes("--rollback")) {
    const wasRunning = !!runningDaemon();
    const r = rollbackUpdate();
    console.log(`Rolled back using ${r.restoredFrom}`);
    if (wasRunning) {
      await stopDaemon();
      console.log(startDaemon());
    }
    return 0;
  }
  const cfg = loadConfig();
  const chk = await checkUpdate(cfg);
  console.log(`  Installed  v${chk.current}  (protocol ${chk.protocol})`);
  console.log(`  Server     v${chk.latest}  (protocol ${chk.serverProtocol})  ${cfg.server}`);
  if (chk.state === "ahead") { console.log("\nThis daemon is NEWER than the server. Update the server instead."); return 11; }
  if (args.includes("--check")) {
    console.log(chk.state === "outdated" ? "\nUpdate available. Run: doroko update" : "\nUp to date.");
    return chk.state === "outdated" ? 10 : 0;
  }
  if (chk.state === "current" && !args.includes("--force")) { console.log("\nAlready up to date."); return 0; }
  const wasRunning = !!runningDaemon();
  console.log("");
  const r = await applyUpdate(cfg, { force: args.includes("--force"), log: (m) => console.log("  " + m) });
  if (!r) { console.log("Already up to date."); return 0; }
  if (wasRunning) {
    console.log("  restarting the daemon"); await stopDaemon(); console.log("  " + startDaemon());
    // report with the NEW binary: this process is still the old one and would print its own (stale) version
    const r = Bun.spawnSync([installedExe(), "status", "--wait", "40"], { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true });
    process.stdout.write(r.stdout.toString()); process.stderr.write(r.stderr.toString());
    return r.exitCode ?? 1;
  }
  console.log(`Updated to v${r.to}. The daemon was not running; start it with: doroko start`);
  return 0;
}

const onoff = (v?: string) => (v === "on" || v === "true" || v === "yes" ? true : v === "off" || v === "false" || v === "no" ? false : undefined);
const after = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

/** `doroko allow|disallow|agents|desktop|updates|policy`: the device owner's local controls (nothing here is reachable from the dashboard). */
function policyCmd(cmd: string, args: string[]) {
  const pathArg = args.filter((a) => !a.startsWith("--")).join(" ");
  if (cmd === "allow") {
    if (args.includes("--list") || !pathArg) { const { home, extra } = listAllowed(); console.log(["Allowed folders:", `  ${home}   (home, always allowed)`, ...extra.map((r) => `  ${r}`)].join("\n")); if (!pathArg) console.log("\nAllow another folder or drive:  doroko allow <folder>   (e.g. doroko allow D:\\code)"); return; }
    const r = allowPath(pathArg);
    console.log(`allowed: ${r.path}\nThe dashboard can now browse it and add workspaces inside it (effective immediately).`);
    if (r.warning) console.log("\nWARNING: " + r.warning);
  } else if (cmd === "disallow") {
    if (!pathArg) throw new Error("usage: doroko disallow <folder>");
    console.log(`no longer allowed: ${disallowPath(pathArg)}\nWorkspaces already added inside it stop working until it is allowed again.`);
  } else if (cmd === "terminal") {
    const toggle = onoff(args.find((a) => !a.startsWith("--")));
    const show = () => console.log(describePolicy().split("\n").filter((l) => /^Remote shell/.test(l)).join("\n"));
    if (toggle === undefined) { show(); console.log("\nTurn the dashboard's remote shell on or off for this device:  doroko terminal on|off"); return; }
    setKey("terminal.enabled", toggle ? "on" : "off");
    show();
    if (!toggle) console.log("\nOpen shells are closed as soon as they next send input; none can be opened until you turn it back on.");
  } else if (cmd === "browser") {
    const toggle = onoff(args.find((a) => !a.startsWith("--")));
    const show = () => console.log(describePolicy().split("\n").filter((l) => /^Remote browser/.test(l)).join("\n"));
    if (toggle === undefined) { show(); console.log("\nA headless browser on this device, shown and driven from the dashboard (end-to-end encrypted). It can reach this device's own services and its network.\nTurn it on or off:  doroko browser on|off"); return; }
    setKey("browser.enabled", toggle ? "on" : "off");
    show();
    if (!toggle) console.log("\nA browser that is open ends as soon as it next receives input; none can be opened until you turn it back on.");
  } else if (cmd === "agents") {
    const toggle = onoff(args.find((a) => !a.startsWith("--")));
    if (args.includes("--trust-repo-config")) throw new Error("--trust-repo-config is no longer used; agent modes now use full CLI permissions.");
    if (toggle === undefined) { console.log(describePolicy().split("\n").filter((l) => /^Agent sessions/.test(l)).join("\n") + "\n\nTurn on agent sessions and continuous development:  doroko agents on"); return; }
    setAgents({ enabled: toggle });
    console.log(describePolicy().split("\n").filter((l) => /^Agent sessions/.test(l)).join("\n"));
  } else if (cmd === "desktop") {
    const words = args.filter((a) => !a.startsWith("--"));
    const show = () => console.log(describePolicy().split("\n").filter((l) => /^Remote (desktop|control)/.test(l)).join("\n"));
    if (words[0] === "control") {
      const toggle = onoff(words[1]);
      if (toggle === undefined) { show(); console.log("\nLet the dashboard use this device's mouse and keyboard while it views the screen:  doroko desktop control on"); return; }
      if (toggle) setKey("desktop.enabled", "on");
      setKey("desktop.control", toggle ? "on" : "off");
      show();
      if (toggle) console.log("\nAnyone signed in to your dashboard account can now operate this computer while viewing it. Turn it off with: doroko desktop control off");
      return;
    }
    const toggle = onoff(words[0]);
    if (toggle === undefined) { show(); console.log("\nEnable view-only screen sharing for this device:  doroko desktop on\nAlso allow mouse and keyboard control:            doroko desktop control on"); return; }
    setKey("desktop.enabled", toggle ? "on" : "off");
    if (!toggle) setKey("desktop.control", "off");
    show();
  } else if (cmd === "updates") {
    const remote = onoff(after(args, "--remote")), auto = onoff(after(args, "--auto")), signed = onoff(after(args, "--signed"));
    if (remote !== undefined || auto !== undefined || signed !== undefined) setUpdates({ allowRemote: remote, auto, requireSignature: signed });
    console.log(describePolicy().split("\n").filter((l) => /^(Remote|Automatic|Signed) updates/.test(l)).join("\n"));
    if (remote === undefined && auto === undefined && signed === undefined) console.log("\nChange:  doroko updates --remote on|off --auto on|off --signed on|off");
  } else if (cmd === "deny") {
    if (!pathArg) throw new Error("usage: doroko deny <folder>   (hides it from the dashboard even if it is inside an allowed folder)");
    console.log(`protected: ${denyPath(pathArg)}\nThe dashboard can no longer see or open it (effective immediately).`);
  } else if (cmd === "undeny") {
    if (!pathArg) throw new Error("usage: doroko undeny <folder>");
    console.log(`no longer protected: ${undenyPath(pathArg)}`);
  } else if (cmd === "files") {
    const words = args.filter((a) => !a.startsWith("--"));
    const sub = words[0] === "write" ? words[1] : words[0];
    const toggle = onoff(sub);
    if (toggle === undefined) {
      console.log(describePolicy().split("\n").filter((l) => /^File editing/.test(l)).join("\n") + "\n\nAllow file editing from the dashboard Files IDE:  doroko files write on");
      return;
    }
    setFiles({ write: toggle });
    console.log(describePolicy().split("\n").filter((l) => /^File editing/.test(l)).join("\n"));
  } else if (cmd === "readonly" || cmd === "network") {
    const v = onoff(args.find((a) => !a.startsWith("--")));
    if (v !== undefined) setOwner(cmd === "readonly" ? { readOnly: v } : { gitNetwork: v });
    console.log(describePolicy().split("\n").filter((l) => (cmd === "readonly" ? /^Read-only/ : /^Git network/).test(l)).join("\n"));
    if (v === undefined) console.log(`\nChange:  doroko ${cmd} on|off`);
  } else if (cmd === "policy" && args[0] === "keys") {
    console.log(Object.entries(KEYS).map(([k, d]) => `  ${k.padEnd(24)} ${d.type === "bool" ? "on/off " : "folders"}  ${d.help}`).join("\n"));
  } else if (cmd === "policy" && args[0] === "get") {
    if (!args[1]) throw new Error("usage: doroko policy get <key>   (keys: doroko policy keys)");
    console.log(JSON.stringify(getKey(args[1])));
  } else if (cmd === "policy" && args[0] === "set") {
    if (!args[1] || args[2] === undefined) throw new Error("usage: doroko policy set <key> <on|off>   (keys: doroko policy keys)");
    setKey(args[1], args[2]);
    console.log(`${args[1]} = ${JSON.stringify(getKey(args[1]))}   (effective immediately)`);
  } else if (cmd === "policy" && args[0] === "reset") {
    if (!args.includes("--yes") && !confirm("Reset ALL policy to the defaults (home only, agents off, remote desktop off, nothing protected, updates default)?")) { console.log("cancelled"); return; }
    resetPolicy(); console.log("policy reset to defaults");
  } else console.log(describePolicy());
}

const HELP = `doroko ${VERSION}: Doroko device daemon and CLI

  doroko                    make sure the daemon is running, then show its status
  doroko status [--wait S]  connection state (--wait S: wait up to S seconds to connect; --json for scripts)
  doroko start | stop | restart
  doroko logs [-f] [-n N]   daemon log (-f to follow); logs --clear [--yes] empties the local log file
  doroko doctor             check everything that can stop this device working (config, daemon, server, service, git, ...)
  doroko update [--check]   install the server's newer signed daemon (--check reports; --force reinstalls; --rollback reverts)
  doroko allow [folder]     let the dashboard browse/add workspaces in a folder or drive (no argument: list)
  doroko disallow <folder>  take a folder back out
  doroko agents [on|off]       agent sessions with full CLI permissions on this device
  doroko terminal [on|off]     allow/block interactive remote shell sessions from the dashboard
  doroko browser [on|off]      allow/block the remote browser (a headless browser on this device, shown in the dashboard)
  doroko files write [on|off]  allow editing, creating, renaming, and deleting workspace files from the dashboard
  doroko desktop [on|off]  enable/disable view-only screen sharing on this device (default off)
  doroko desktop control [on|off]  also allow mouse/keyboard control while sharing (default off)
  doroko updates            show/change update policy (--remote on|off, --auto on|off, --signed on|off)
  doroko deny <folder>      hide a folder from the dashboard even inside an allowed folder (undeny to undo)
  doroko readonly [on|off]  make the dashboard unable to change anything on this device
  doroko network [on|off]   allow/block git fetch, pull, push, clone and network-backed submodules from the dashboard
  doroko policy             show everything the dashboard is allowed to do here
  doroko policy keys|get <key>|set <key> <on|off>|reset   generic, validated policy editor
  doroko expose [port]      let your other devices reach 127.0.0.1:<port> here through a tunnel (no argument: list); unexpose <port> to stop
  doroko tunnel add <device> <port> [local]   open localhost:<local> here that reaches <port> on another of your devices (also: tunnel list | remove <local>)
  doroko fingerprint        this device's encryption key fingerprint (compare it with what another device shows before trusting it)
  doroko account            which account key this device belongs to (compare its fingerprint with Account in the dashboard)
  doroko account trust <code>  trust the account key shown in the dashboard, then enter the printed pairing code there
  doroko account reset      forget it (to move this device to another account); only possible here, on the device
  doroko peers [forget <device>]  the other devices whose keys this one remembers (forget: learn a reinstalled device's new key)
  doroko uninstall [--yes]  stop the daemon and remove Doroko from this machine
  doroko version
  (internal) run, enroll --server URL`;

async function main() {
  const [cmd, ...rest] = Bun.argv.slice(2);
  switch (cmd) {
    case "run": return run();
    case "enroll": { const i = rest.indexOf("--server"); await enroll(rest[i + 1] ?? ""); return; }
    case "version": case "--version": case "-v": console.log(VERSION); return;
    case "help": case "--help": case "-h": console.log(HELP); return;
    case "status": {
      const wi = rest.indexOf("--wait");
      process.exit(await status({ wait: wi >= 0 ? Math.min(300, Math.max(0, Number(rest[wi + 1]) || 30)) : 0, json: rest.includes("--json") }));
    }
    case "start": {
      if (!enrolled()) throw new Error("not enrolled; generate an install command in the dashboard");
      if (readStatus()?.state === "revoked") throw new Error("the server removed this device, so it cannot connect. Run `doroko uninstall`, or enroll again with a new install command from the dashboard");
      if (runningDaemon()) { console.log("already running"); return; }
      console.log(startDaemon()); return;
    }
    case "stop": console.log(await stopDaemon()); return;
    case "restart": console.log(await stopDaemon()); console.log(startDaemon()); return;
    case "logs": return logs(rest);
    case "update": process.exit(await updateCmd(rest));
    case "doctor": process.exit(await runDoctor());
    case "expose": case "unexpose": {
      if (!rest[0]) {
        const ports = tunnelPolicy().ports;
        console.log(ports.length ? `Ports your other devices can reach through a tunnel (127.0.0.1 only):\n${ports.map((p) => `  ${p}`).join("\n")}\nStop one with: doroko unexpose <port>` : "No port is exposed. Expose one with: doroko expose <port>   (then, on another device: doroko tunnel add <this device> <port>)");
        return;
      }
      const port = Number(rest[0]);
      const list = cmd === "expose" ? exposePort(port) : unexposePort(port);
      console.log(cmd === "expose"
        ? `exposed 127.0.0.1:${port} (applies at once). Your other devices can now open it with: doroko tunnel add ${hostname()} ${port}\nExposed now: ${list.join(", ")}\nOnly this device's own loopback address is reachable, never anything else on its network.`
        : `no longer exposed: ${port} (new connections are refused at once)${list.length ? `. Still exposed: ${list.join(", ")}` : ""}`);
      return;
    }
    case "tunnel": {
      const sub = rest[0] ?? "list";
      if (sub === "add") {
        const [, device, remote, local] = rest;
        if (!device || !remote) throw new Error("usage: doroko tunnel add <device> <port on that device> [local port]");
        const t = addTunnel(device, Number(remote), local ? Number(local) : Number(remote));
        console.log(`tunnel added: localhost:${t.local} -> port ${t.remote} on "${t.device}" (end-to-end encrypted, applies within a couple of seconds if the daemon is running).\nOn "${t.device}" run once: doroko expose ${t.remote}\nThe first time, compare the key it shows with \`doroko fingerprint\` run on "${t.device}" (see: doroko peers).`);
        return;
      }
      if (sub === "remove") {
        if (!rest[1]) throw new Error("usage: doroko tunnel remove <local port>");
        const t = removeTunnel(Number(rest[1]));
        console.log(`tunnel removed: localhost:${t.local} (was port ${t.remote} on "${t.device}")`);
        return;
      }
      if (sub !== "list") throw new Error("usage: doroko tunnel add <device> <port> [local] | list | remove <local>");
      const defs = loadTunnels(), st = readTunnelState();
      if (!defs.length) { console.log("No tunnels. Add one with: doroko tunnel add <device> <port on that device> [local port]"); return; }
      for (const d of defs) {
        const s = st?.tunnels.find((x) => x.local === d.local);
        console.log(`  localhost:${String(d.local).padEnd(6)} -> ${d.device}:${d.remote}   ${s ? (s.state === "listening" ? `listening${s.connections ? `, ${s.connections} open` : ""}` : `PROBLEM: ${s.error ?? "not listening"}`) : "(the daemon has not picked it up: is it running? doroko status)"}${s?.state === "listening" && s.error ? `   last error: ${s.error}` : ""}`);
      }
      return;
    }
    case "fingerprint": {
      console.log(`This device's encryption key (used for the encrypted channels between your devices):\n  ${fingerprint(peerruntime.identity().publicHex)}\nOn another device, \`doroko peers\` shows the key it remembers for this one: the two must match.`);
      return;
    }
    case "account": {
      const account = await import("./account.ts");
      if (rest[0] === "reset") {
        if (!account.hasState()) { console.log("This device has no account key."); return; }
        if (!rest.includes("--yes") && !rest.includes("-y") && !confirm("Forget this device's account key? Until a trusted browser of an account sets one again, any signed-in dashboard of its owner can reach it. Continue?")) { console.log("cancelled"); return; }
        account.reset();
        console.log("Account key forgotten. Restart the daemon (doroko restart) so open sessions end.");
        return;
      }
      if (rest[0] === "trust") {
        if (!rest[1]) throw new Error("usage: doroko account trust <code>   (the code is shown in the dashboard when you add or authorize this device)");
        const t = account.trust(rest.slice(1).join(""));
        console.log(`Account key ${t.fingerprint}\nEnter this pairing code in the dashboard:\n\n     ${t.pairing}\n`);
        return;
      }
      const s = account.status();
      if (!s.acct && "expect" in s && s.expect) {
        const { pairingCode } = await import("../shared/account.ts");
        console.log(`Waiting for account key ${fingerprint(s.expect)}.\nEnter this pairing code in the dashboard: ${pairingCode(s.expect, loadConfig().deviceId, peerruntime.identity().publicHex)}`);
        return;
      }
      console.log(s.acct
        ? `This device belongs to the account key:
  ${s.fingerprint}
In the dashboard, Account shows your account key's fingerprint: the two must match. Only browsers trusted for it can reach this device.`
        : "This device has no account key yet: any signed-in dashboard of its owner can reach it. Set one up in the dashboard (Account → Account key), then authorize this device.");
      return;
    }
    case "peers": {
      if (rest[0] === "forget") {
        if (!rest[1]) throw new Error("usage: doroko peers forget <device name>");
        const n = peerruntime.pinStore().forget(rest.slice(1).join(" "));
        console.log(n ? `forgot ${n} device${n > 1 ? "s" : ""}: its key will be learned again at the next contact` : "no remembered device by that name (see: doroko peers)");
        return;
      }
      const list = peerruntime.pinStore().list();
      console.log(list.length ? "Devices whose encryption keys this device remembers (compare each with `doroko fingerprint` on that device):" : "No other device has used an encrypted channel with this one yet.");
      for (const d of list) console.log(`  ${d.name.padEnd(24)} ${d.fingerprint}   (first seen ${new Date(d.at).toLocaleDateString()})`);
      return;
    }
    case "allow": case "disallow": case "deny": case "undeny": case "readonly": case "network": case "files": case "terminal": case "browser": case "agents": case "desktop": case "updates": case "policy": return policyCmd(cmd, rest);
    case "uninstall": {
      if (!rest.includes("--yes") && !rest.includes("-y")) {
        const ok = confirm(`This stops the Doroko daemon and removes it, its settings and logs from this machine (${configDir()}). Continue?`);
        if (!ok) { console.log("cancelled"); return; }
      }
      for (const s of await uninstall()) console.log("  - " + s);
      console.log(`Doroko has been removed. (Cloned repos under ~/Doroko, if any, were left alone.)`);
      return;
    }
    case undefined: { // plain `doroko`: ensure it's running in the background, then show status
      if (enrolled() && !runningDaemon() && readStatus()?.state !== "revoked") { console.log("Starting Doroko in the background... " + startDaemon()); await Bun.sleep(1500); }
      process.exit(await status({ wait: 0, json: false }));
    }
    default: console.log(HELP); process.exit(1);
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error("error:", e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
