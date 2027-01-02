import { keepUsageFresh } from "./agentusage.ts";
import { rmSync } from "node:fs";
import { refreshAgentEnv } from "./agentenv.ts";
import { hostname, platform, arch } from "node:os";
import { join } from "node:path";
import { watchServer, retryDelay } from "./serverconnection.ts";
import { parseServerMsg } from "../shared/protocol.ts";
import { DAEMON_VERSION, MIN_PEER_PROTOCOL, PROTOCOL_VERSION, cmpVersion, protocolOk } from "../shared/version.ts";
import { checkServer, enrolled, hasServer, loadConfig, saveConfig, type Config, type ServerConfig } from "./config.ts";
import * as setup from "./setup.ts";
import { SETUP_MINUTES } from "../shared/setup.ts";
import { meets, relayName } from "../shared/meet.ts";
import * as meeting from "./meeting.ts";
import { createHash, randomBytes } from "node:crypto";
import * as account from "./account.ts";
import { enrollPurpose } from "../shared/identity.ts";
import { machineHash } from "./hwid.ts";
import { challenge, deviceProof } from "./serverauth.ts";
import { hasCopy, recoverToBrowser, recoverToFile } from "./recover.ts";
import * as peerruntime from "./peerruntime.ts";
import { sweepLeftovers } from "./browsercdp.ts";
import { dropIdentity, fingerprint, loadIdentity } from "./identity.ts";
import { TunnelManager, addTunnel, loadTunnels, readTunnelState, removeTunnel, setManager } from "./tunnel.ts";
import { exposePort, unexposePort } from "./policycli.ts";
import { sitePolicy, tunnelPolicy } from "./policy.ts";
import { Logger, clearLogFiles, readLogEntries } from "./log.ts";
import { configDir } from "./paths.ts";
import { updatePolicy } from "./policy.ts";
import { runDoctor } from "./doctor.ts";
import { KEYS, allowPath, denyPath, describePolicy, disallowPath, getKey, listAllowed, resetPolicy, setAgents, setFiles, setKey, setOwner, undenyPath } from "./policycli.ts";
import { handleRpc } from "./rpc.ts";
import { vscodeCmd } from "./editorcli.ts";
import { backupCmd, restoreCmd } from "./backupcli.ts";
import { sweepBackups } from "./backup.ts";
import { installedExe, isInstalledBinary, serviceInstalled, startDaemon, stopDaemon, uninstall } from "./service.ts";
import { applyUpdate, assertSafeExecution, checkUpdate, cleanupOldBinary, getDaemonReleaseProof, requestCliApproval } from "./update.ts";
import * as updaterequest from "./updaterequest.ts";
import { initStatus, patchStatus, readStatus, runningDaemon, type DaemonStatus } from "./status.ts";
import { recoverContinuations } from "./agentchat.ts";
import * as continuous from "./continuous.ts";
import * as desktop from "./desktop.ts";
import * as relay from "./relay.ts";
import * as p2p from "./p2p.ts";
import * as uplink from "./uplink.ts";
import { migrateLocalSchedules } from "./bridge/legacyschedules.ts";

export const VERSION = DAEMON_VERSION;

/** Trust the account from DOROKO_ACCOUNT and print the pairing code to enter in the dashboard. */
async function trustFromInstall() {
  const code = process.env.DOROKO_ACCOUNT;
  if (!code) return;
  const t = account.trust(code);
  console.log(`\nAccount key ${t.fingerprint}\nEnter this pairing code in the dashboard:\n\n     ${t.pairing}\n`);
}

async function enroll(serverArg: string) {
  const server = checkServer(serverArg).origin;
  const tok = process.env.DOROKO_TOKEN; // via env, never argv (argv is visible to other local users)
  if (!tok) throw new Error("DOROKO_TOKEN not set");
  // Already set up for this server: it stays the device it is. Otherwise its id comes from the machine, so the same one is not added twice
  // when its settings were lost; only when another device of the account answers to that id, it takes a random one.
  let prev: Config | null = null;
  try { if (enrolled()) { const c = loadConfig(); if (!c.server || new URL(c.server).origin === server) prev = c; } } catch {}
  const startOver = () => { dropIdentity(configDir()); account.reset(); }; // a removed key never counts again: it takes a new one, and the owner's approval
  const st = account.state();
  if (st?.revoked?.revoked.includes(st.cred.pk) || (prev && readStatus()?.state === "revoked")) startOver();
  const hw = machineHash(server), random = () => randomBytes(12).toString("base64url");
  let deviceId = prev?.deviceId ?? (hw ? createHash("sha256").update(hw).digest("base64url").slice(0, 16) : random());
  const purpose = enrollPurpose(createHash("sha256").update(tok).digest("hex")), name = (hostname().slice(0, 64) || "device").replace(/[\x00-\x1f\x7f|]/g, " ");
  let member: boolean | undefined;
  for (let attempt = 0; member === undefined; attempt++) {
    if (attempt === 4) throw new Error("the server kept refusing this device; generate a new install command");
    const nonce = await challenge(server), identity = loadIdentity(configDir()), cred = account.state()?.cred;
    const res = await fetch(`${server}/api/enroll/redeem`, {
      method: "POST", headers: { "content-type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ token: tok, name, nonce, device: deviceProof({ server, deviceId }, purpose, nonce, identity, cred?.dev === deviceId ? cred : undefined) }),
    });
    if (!res.ok) throw new Error(`enrollment rejected (${res.status})`);
    const r = (await res.json()) as { ok?: unknown; member?: unknown; taken?: unknown; revoked?: unknown };
    if (r.taken === true) deviceId = random();
    else if (r.revoked === true) startOver();
    else if (r.ok === true) member = r.member === true;
    else throw new Error("the server sent an invalid enrollment");
  }
  rmSync(join(configDir(), "status.json"), { force: true }); // the server accepted this machine: clear any old "removed" marker
  saveConfig({ server, deviceId });
  console.log(member ? `already belongs to your account on ${server}: kept this device (no duplicate added)` : "enrolled with " + server);
  await trustFromInstall();
}

/**
 * `doroko setup [account code]`: add this device without a Doroko server (shared/setup.ts), or authorize one whose server cannot be reached.
 * `--prepare` only writes down whose device it is: the installer runs that first, and the rest once the daemon runs.
 */
async function setupCmd(args: string[]) {
  const relays: string[] = [], words: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === "--relay") relays.push(args[++i] ?? ""); else if (!args[i]!.startsWith("--")) words.push(args[i]!);
  const code = words.join("") || process.env.DOROKO_ACCOUNT || "", st = account.state();
  if (st?.revoked?.revoked.includes(st.cred.pk) || (enrolled() && readStatus()?.state === "revoked")) { dropIdentity(configDir()); account.reset(); rmSync(join(configDir(), "status.json"), { force: true }); }
  if (account.pinned()) { console.log(`This device already belongs to account key ${fingerprint(account.pinned()!)}. To move it to another account, run first: doroko account reset`); return; }
  if (code) console.log(`Account key ${account.trust(code).fingerprint}`);
  const acct = account.expected();
  if (!acct) throw new Error("usage: doroko setup <account code>   (Doroko shows it under Devices → Add device)");
  if (!enrolled()) {
    const hw = machineHash(undefined);
    saveConfig({ deviceId: hw ? createHash("sha256").update(hw).digest("base64url").slice(0, 16) : randomBytes(12).toString("base64url") });
  }
  if (args.includes("--prepare")) return;
  if (!runningDaemon()) console.log("Starting Doroko in the background... " + startDaemon());
  const got = await setup.begin(acct, relays), until = Date.now() + SETUP_MINUTES * 60_000;
  console.log(`\nEnter this code in Doroko, under Devices → Add device:\n\n     ${got.code}\n\nIt works once, within ${SETUP_MINUTES} minutes. This device waits at ${got.relays.map(relayName).join(", ")}.`);
  while (Date.now() < until) {
    await Bun.sleep(1000);
    if (account.pinned()) { console.log("\nThis device now belongs to your account. You can close this."); return; }
  }
  setup.clear();
  throw new Error("nobody entered the code in time. Run doroko setup again for a new one.");
}

/** `doroko web [on | off] [--port N]`: the web app, served by this device to itself. */
async function webCmd(args: string[]) {
  const i = args.indexOf("--port"), port = i >= 0 ? args[i + 1] : undefined, [word, more] = args.filter((_, k) => i < 0 || (k !== i && k !== i + 1));
  if (more || (word && !["on", "off"].includes(word)) || (i >= 0 && (!port || word === "off"))) throw new Error("usage: doroko web [on | off] [--port <number>]");
  if (word === "off") { setKey("web.enabled", "off"); console.log("The web app is no longer served on this device. What your browser keeps for it stays there until you clear it."); return; }
  if (!account.pinned()) throw new Error("this device belongs to no account yet. Add it first: Doroko shows the command under Devices → Add device");
  const was = sitePolicy();
  if (port) setKey("web.port", port);
  if (!was.enabled) setKey("web.enabled", "on");
  const site = await import("./localsite.ts"), now = sitePolicy(), address = await site.ready(now.port);
  console.log(`Doroko is at ${address}\nOnly browsers on this device can open it. Stop it with: doroko web off`);
  if (!was.enabled || was.port !== now.port) console.log("\nTo your browser this is a new address, so get your account there once: choose Use recovery code, and run here: doroko account recover --relays");
  if (!meets(peerruntime.meetSettings())) console.log("\nThe app finds your devices through relays there, and those are off. Turn them on where you use Doroko now: Account → Finding devices.");
  if (!word) { if (!site.openBrowser(address)) console.log("\nOpen that address in a browser on this device."); }
}

/** `doroko server [address | off]`: whether this device also connects to a Doroko server. */
async function serverCmd(args: string[]) {
  const cfg = loadConfig(), to = args[0];
  if (!to) { console.log(cfg.server ? `Connects to ${cfg.server}\nStop using a server:  doroko server off` : "Uses no Doroko server: browsers and your other devices find it through relays.\nUse one:  doroko server https://doroko.example.com"); return; }
  if (!account.pinned()) throw new Error("authorize this device for your account first");
  if (to === "off") {
    if (!cfg.server) { console.log("This device uses no server already."); return; }
    if (!meets(peerruntime.meetSettings())) throw new Error("without a server this device can only be found through relays, and those are off. Turn them on first: Account → Finding devices → Relays first");
    const { server, secret: _, ...rest } = cfg;
    saveConfig({ ...rest, app: new URL(server).origin, releases: undefined });
    console.log(`No longer connects to ${server}. It is only asked for updates, when you check for one.`);
  } else {
    const server = checkServer(to).origin;
    saveConfig({ ...cfg, server });
    console.log(`Connects to ${server} from now on.`);
  }
  if (runningDaemon()) { console.log(await stopDaemon()); console.log(startDaemon()); }
}

const REMOVED_MSG = "This device was removed from its account, so its access no longer works. Run `doroko uninstall` to clean up, or add it again: Doroko shows the command under Devices → Add device.";

// ---------------- the daemon (foreground; started by the OS service or `doroko start`) ----------------
function run() {
  const cfg = loadConfig();
  account.onChange(() => uplink.hello());
  const logger = new Logger(configDir());
  assertSafeExecution(logger);
  peerruntime.init(logger);
  sweepLeftovers(); // a browser left behind by an earlier crash
  sweepBackups();
  const tunnels = new TunnelManager({ node: () => peerruntime.node(), logger });
  setManager(tunnels); // the dashboard lists and closes them through this
  keepUsageFresh();
  tunnels.start(); // local ports that lead to other devices (doroko tunnel add ...)
  logger.info(`encryption key for channels to your other devices: ${fingerprint(peerruntime.identity().publicHex)} (doroko fingerprint)`);
  continuous.recover(logger);
  recoverContinuations(logger);
  void import("./desks.ts").then((d) => { d.recover(logger); d.startTicks(logger); void import("./handoff.ts").then((h) => setInterval(() => h.lookAtWork(logger), 4000)); void import("./pullwatch.ts").then((p) => setInterval(() => p.watchPulls(logger), 10_000)); void import("./followup.ts").then((f) => setInterval(() => f.followUp(logger), 30_000)); void import("./notices.ts").then((n) => n.start()); }); // agents: what waited, and speaking up
  setTimeout(() => void import("./usagelog.ts").then((u) => u.catchUp(logger)), 90_000); // the chats are loaded by then
  void import("./cardtrees.ts").then((c) => { const go = () => void c.tidy(logger).catch(() => {}); setTimeout(go, 60_000); setInterval(go, 30 * 60_000); }); // copies of finished cards that were still in use
  void import("./schedule.ts").then((s) => s.start(logger)); // this device's own calendar and agent queue
  void import("./localsite.ts").then((s) => s.watch(logger)); // the web app for browsers on this device, when its owner wants that
  void import("./editor.ts").then((e) => e.watch(logger)); // code editors on this device, when its owner wants that
  setup.watch(logger); // `doroko setup` waits for a browser through this daemon
  updaterequest.watch(logger); // `doroko update` in a terminal here asks the browsers through this daemon
  let attempt = 0;
  let ws: WebSocket | null = null;

  const setStatus = patchStatus;
  initStatus({ pid: process.pid, version: VERSION, state: "starting", startedAt: Date.now(), since: Date.now(), updatedAt: 0, lastError: "", attempt: 0, nextRetryAt: 0, serverVersion: "", serverProtocol: 0, latest: "" });
  refreshAgentEnv(); // in the background, so the first agent does not wait for a login shell
  cleanupOldBinary(); // leftover from a Windows self-update
  setInterval(() => setStatus({}), 30_000); // freshness heartbeat for `status`

  // Last-resort crash handling: record the reason, then exit non-zero so the OS supervisor restarts us.
  const die = (what: string) => (e: unknown) => { logger.error(`${what}: ${e instanceof Error ? e.stack : e}`); setTimeout(() => process.exit(1), 100); };
  process.on("uncaughtException", die("uncaughtException"));
  process.on("unhandledRejection", die("unhandledRejection"));
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => { logger.info(`received ${sig}, shutting down`); setStatus({ state: "stopping" }); setTimeout(() => process.exit(0), 100); });

  logger.info(`daemon ${VERSION} starting (${platform()}/${arch()}), pid ${process.pid}, ${cfg.server ? `server ${cfg.server}` : "no server"}`);

  const removed = () => {
    logger.warn("this device was removed from its account; stopping. Run `doroko uninstall` to clean up.");
    setStatus({ state: "revoked", lastError: REMOVED_MSG, nextRetryAt: 0 });
    setTimeout(() => process.exit(0), 300); // exit 0: no supervisor restarts a device its owner removed
  };

  /** Without a server there is nothing to connect to: browsers and devices come in through the relays (daemon/meeting.ts), or the local network. */
  const alone = () => {
    let was = "", moved = false;
    const look = () => {
      const s = account.state();
      if (s?.revoked?.revoked.includes(s.cred.pk)) return removed();
      if (s && !moved) { moved = true; void migrateLocalSchedules(logger); }
      const all = meeting.view().relays, up = all.filter((r) => r.state === "open").length, relays = all.length ? `${up} of ${all.length} relays` : "";
      const lastError = !s ? "not added to an account yet. Run: doroko setup" : !all.length ? "relays are off and this device uses no server, so only your devices on the same network find it. Turn them on (Account → Finding devices) or run: doroko server https://…"
        : up ? "" : "none of the relays can be reached right now";
      if (was === (was = JSON.stringify([relays, lastError]))) return;
      setStatus({ state: s && up ? "connected" : "disconnected", relays, lastError, nextRetryAt: 0 });
      logger[lastError ? "warn" : "info"](lastError || `can be found through ${relays}`);
    };
    look();
    setInterval(look, 2000);
  };

  const connect = (cfg: ServerConfig) => {
    const wsUrl = cfg.server.replace(/^http/, "ws") + "/ws/device", again = () => connect(cfg);
    setStatus({ state: "connecting", nextRetryAt: 0 });
    // The old secret is only for a device from before 0.5.15 that was never authorized: it has nothing else to show yet.
    const sock = new WebSocket(wsUrl, (cfg.secret && !account.pinned() ? { headers: { authorization: `Bearer ${cfg.deviceId}.${cfg.secret}` } } : {}) as any);
    ws = sock;
    let nonce = "";
    const hello = () => {
      if (!nonce || sock.readyState !== 1) return;
      const s = account.state(), identity = peerruntime.identity();
      const auth = s || !cfg.secret ? { auth: deviceProof(cfg, "connect", nonce, identity, s?.cred) } : {};
      sock.send(JSON.stringify({ t: "hello", version: VERSION, protocol: PROTOCOL_VERSION, hostname: hostname().slice(0, 128), os: platform(), arch: arch(), idpk: identity.publicHex, ...auth, ...(s?.revoked ? { revoked: s.revoked } : {}), ...(s?.pqRoot ? { pqRoot: s.pqRoot } : {}), ...getDaemonReleaseProof() }));
    };
    uplink.onHello(hello);
    let errMsg = "";
    const watchdog = watchServer(sock, reason => { errMsg = reason; });
    sock.onmessage = (ev) => {
      const m = parseServerMsg(ev.data);
      if (!m) return;
      if (m.t === "challenge") { if (!nonce) { nonce = m.nonce; hello(); } }
      else if (m.t === "welcome") {
        watchdog.welcome(); attempt = 0;
        if (!protocolOk(m.protocol, MIN_PEER_PROTOCOL)) { // the SERVER is too old for this daemon
          const msg = `the server is too old for this daemon (server protocol ${m.protocol}, need ${MIN_PEER_PROTOCOL}+). Ask the server admin to update it.`;
          logger.warn(msg); setStatus({ state: "disconnected", lastError: msg, serverVersion: m.version, serverProtocol: m.protocol, latest: m.latest });
          sock.close(1000, "server too old"); return;
        }
        const first = m.limited && `${m.limited}${m.latest ? `; latest is ${m.latest}` : ""}. ${updatePolicy().allowRemote ? "Approve the update on this device's page in Doroko" : "Run doroko update and approve the request in a trusted browser"}: until then only your browser can reach it, for that.`;
        if (first) logger.warn(first);
        setStatus({ state: first ? "disconnected" : "connected", lastError: first || "", attempt: 0, nextRetryAt: 0, serverVersion: m.version, serverProtocol: m.protocol, latest: m.latest });
        if (!first) logger.info(`connected (server ${m.version || "unknown version"}, protocol ${m.protocol})`);
        if (m.protocol < PROTOCOL_VERSION) logger.warn(`the server is older than this daemon (protocol ${m.protocol} < ${PROTOCOL_VERSION}); some features may be unavailable until the server is updated`);
        uplink.connect({ send: (msg) => { if (sock.readyState === 1) sock.send(JSON.stringify(msg)); else throw new Error("offline"); } });
        if (first) return; // it answers its owner's browser, and asks nothing of the server
        peerruntime.serverBack();
        void migrateLocalSchedules(logger);
        if (m.latest && cmpVersion(m.latest, VERSION) > 0) {
          logger.info(`update available: ${VERSION} -> ${m.latest}`);
        }
      }
      else if (m.t === "incompatible") { // too old for this server altogether
        const msg = `${m.reason || `the server requires a newer daemon (protocol ${m.minProtocol}+, this one is ${PROTOCOL_VERSION})`}${m.latest ? `; latest is ${m.latest}` : ""}.`;
        logger.warn(msg); setStatus({ state: "disconnected", lastError: msg, latest: m.latest });
      }
      else if (m.t === "res") uplink.onResponse(m);
      else if (m.t === "relay") relay.receive(m); // a sealed frame of a channel the server carries
      else if (m.t === "rpc") {
        handleRpc(logger, m.method, m.params).then((r) => {
          if (sock.readyState === 1) sock.send(JSON.stringify({ t: "rpc_res", id: m.id, ...r }));
        });
      }
    };
    sock.onclose = (ev) => {
      watchdog.stop();
      if (ws !== sock) return;
      ws = null;
      uplink.connect(null);
      // What runs over WebRTC stays up without the server: dashboard channels and their watches (daemon/rtcrpc.ts), remote shells,
      // remote desktop video, channels between devices and direct file transfers. Each ends on its own when its peer goes away.
      // So do the sessions that set up channels: a browser may come in through another device meanwhile.
      if (ev.code === 4001) return removed(); // removed in the dashboard while connected
      if (ev.code === 4002) { // the server refuses this (too old) daemon: keep the explanation set by the "incompatible" message, retry slowly
        logger.warn("the server refused this daemon as too old; retrying in 60s");
        setStatus({ state: "disconnected", nextRetryAt: Date.now() + 60_000 });
        setTimeout(again, 60_000);
        return;
      }
      if (ev.code === 4003) {
        const msg = "the server does not know this device: it was never authorized for an account (or that took too long). Generate a new install command in the dashboard and run it here.";
        logger.warn(msg); setStatus({ state: "disconnected", lastError: msg, nextRetryAt: Date.now() + 60_000 });
        setTimeout(again, 60_000);
        return;
      }
      const delay = retryDelay(attempt++);
      const why = errMsg || `closed (code ${ev.code}${ev.reason ? ": " + String(ev.reason).slice(0, 80) : ""})`;
      // Keep local jobs and authenticated WebRTC sessions alive even through long outages.
      logger.warn(`disconnected: ${why}; retry in ${Math.round(delay / 1000)}s`);
      setStatus({ state: "disconnected", lastError: why, attempt, nextRetryAt: Date.now() + delay });
      setTimeout(again, delay);
    };
    sock.onerror = (ev: any) => { errMsg = String(ev?.message ?? ev?.error?.message ?? "connection failed").slice(0, 160); }; // onclose handles reconnect
  };
  if (hasServer(cfg)) connect(cfg); else alone();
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
  if (st?.state === "revoked") return "REMOVED from its account (access revoked)";
  if (!st) return "not running";
  if (st.state === "connected") return st.relays ? `can be found through ${st.relays}` : `connected for ${ago(st.since)}`;
  if (st.state === "connecting") return "connecting...";
  if (st.state === "starting") return "starting...";
  if (st.state === "stopping") return "stopping";
  if (st.relays !== undefined) return "cannot be found right now";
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
  console.log(`  Daemon   ${st && !revoked ? `running (pid ${st.pid}, up ${ago(st.startedAt)})` : revoked ? "stopped (this device was removed from its account)" : "NOT RUNNING"}${serviceInstalled() ? "" : isInstalledBinary() ? "  [no system service installed]" : ""}`);
  console.log(`  Link     ${describe(st)}`);
  const srvInfo = st?.serverVersion ? ` (v${st.serverVersion}, protocol ${st.serverProtocol})` : "";
  console.log(`  Version  ${VERSION} (protocol ${PROTOCOL_VERSION})${st?.latest && cmpVersion(st.latest, VERSION) > 0 ? `   UPDATE AVAILABLE: ${st.latest}, run \`doroko update\`` : ""}`);
  console.log(`  Server   ${cfg.server ? cfg.server + srvInfo : "none (doroko server https://… to use one)"}`);
  if (st?.serverProtocol && st.serverProtocol < PROTOCOL_VERSION) console.log(`  Notice   the server is older than this daemon (protocol ${st.serverProtocol} < ${PROTOCOL_VERSION}); ask the admin to update the server`);
  if (!connected && !revoked && cfg.server) console.log(`  Reach    ${await probeServer(cfg.server)}`);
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
    if (!args.includes("--yes") && !confirm(`Delete ${n - 1} entries from this device's log file? (The newest is kept so numbering continues.)`)) { console.log("cancelled"); return; }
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
  if (args.includes("--rollback")) throw new Error("local backups cannot be approved for installation. Use doroko update --force to request a signed reinstall.");
  const cfg = loadConfig();
  const chk = await checkUpdate(cfg);
  console.log(`  Installed  v${chk.current}  (protocol ${chk.protocol})`);
  console.log(`  ${cfg.server ? "Server " : "Release"}    v${chk.latest}  (protocol ${chk.serverProtocol})  ${cfg.server ?? cfg.app}`);
  if (chk.state === "ahead") { console.log("\nThis daemon is NEWER than what is offered there."); return 11; }
  if (args.includes("--check")) {
    console.log(chk.state === "outdated" ? "\nUpdate available. Run: doroko update" : "\nUp to date.");
    return chk.state === "outdated" ? 10 : 0;
  }
  if (chk.state === "current" && !args.includes("--force")) { console.log("\nAlready up to date."); return 0; }
  const by = await requestCliApproval(cfg, chk, console.log);
  const wasRunning = !!runningDaemon();
  const r = await applyUpdate(cfg, { by, force: args.includes("--force"), log: (m) => console.log("  " + m) });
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
    if (args.length) {
      if (args.length !== 2 || args[0] !== "--remote" || onoff(args[1]) === undefined) {
        throw new Error("usage: doroko updates [--remote on|off]. All updates require a signed release and trusted browser approval.");
      }
      setKey("updates.allowRemote", onoff(args[1]) ? "on" : "off");
    }
    console.log(describePolicy().split("\n").filter((l) => /^(Remote updates|Update approval)/.test(l)).join("\n"));
    if (!args.length) console.log("\nChange:  doroko updates --remote on|off");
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
  doroko setup <account code> [--relay wss://…]   add this device without a Doroko server: prints a one-time code to enter in Doroko
  doroko server [address | off]   connect to a Doroko server too, or stop using one (then it is only found through relays)
  doroko web [on|off] [--port N]   serve the web app on this device, to its own browsers only, and open it (on: without opening it; default off)
  doroko vscode [on|off]    use Doroko inside VS Code, Cursor, Windsurf or VSCodium: installs the extension and approves it (also: list, remove <number>)
  doroko backup [file]      save everything Doroko has on this device in one encrypted file
  doroko restore <file>     put a backup back on this device (--list: what is in it; --device <name>: which one of several)
  doroko logs [-f] [-n N]   daemon log (-f to follow); logs --clear [--yes] empties the local log file
  doroko doctor             check everything that can stop this device working (config, daemon, server, service, git, ...)
  doroko update [--check]   request trusted browser approval to update (--check only reports, --force requests reinstall)
  doroko allow [folder]     let the dashboard browse/add workspaces in a folder or drive (no argument: list)
  doroko disallow <folder>  take a folder back out
  doroko agents [on|off]       agent sessions with full CLI permissions on this device
  doroko terminal [on|off]     allow/block interactive remote shell sessions from the dashboard
  doroko browser [on|off]      allow/block the remote browser (a headless browser on this device, shown in the dashboard)
  doroko files write [on|off]  allow editing, creating, renaming, and deleting workspace files from the dashboard
  doroko desktop [on|off]  enable/disable view-only screen sharing on this device (default off)
  doroko desktop control [on|off]  also allow mouse/keyboard control while sharing (default off)
  doroko updates            show update requirements or change dashboard initiation (--remote on|off)
  doroko deny <folder>      hide a folder from the dashboard even inside an allowed folder (undeny to undo)
  doroko readonly [on|off]  make the dashboard unable to change anything on this device
  doroko network [on|off]   allow/block git fetch, pull, push, clone and network-backed submodules from the dashboard
  doroko policy             show everything the dashboard is allowed to do here
  doroko policy keys|get <key>|set <key> <on|off>|reset   generic, validated policy editor
  doroko expose [port]      let your other devices reach 127.0.0.1:<port> here through a tunnel (no argument: list); unexpose <port> to stop
  doroko tunnel add <device> <port> [local]   open localhost:<local> here that reaches <port> on another of your devices (also: tunnel list | remove <local>)
  doroko fingerprint        this device's encryption key fingerprint (compare it with what another device shows before trusting it)
  doroko mesh               list known authorized devices, favorites first
  doroko mesh name <id> [name]  set a shared display name (omit to clear)
  doroko mesh group <id> [group]  set or clear a shared group
  doroko mesh favorite <id> on|off  share a favorite across devices
  doroko account            which account key this device belongs to (compare its fingerprint with Account in the dashboard)
  doroko account trust <code>  trust the account key shown in the dashboard, then enter the printed pairing code there
  doroko account recover    get your account back in a new browser, with a one-time code from here and your recovery code there
  doroko account recover --relays     the same, also through public relays (when this device cannot reach the server, and relays are not turned on)
  doroko account recover --file [path]  save the encrypted recovery copy as a file instead
  doroko account reset [--forget]  forget it (to move this device to another account; --forget: without its settings); only possible here, on the device
  doroko peers [forget <device>]  the other devices whose keys this one remembers (forget: learn a reinstalled device's new key)
  doroko uninstall [--yes]  stop the daemon and remove Doroko from this machine
  doroko version
  (internal) run, enroll --server URL`;

async function main() {
  const [cmd, ...rest] = Bun.argv.slice(2);
  switch (cmd) {
    case "run": return run();
    case "enroll": { const i = rest.indexOf("--server"); await enroll(rest[i + 1] ?? ""); return; }
    case "setup": return setupCmd(rest);
    case "server": return serverCmd(rest);
    case "web": return webCmd(rest);
    case "vscode": return vscodeCmd(rest);
    case "backup": return backupCmd(rest);
    case "restore": return restoreCmd(rest);
    case "version": case "--version": case "-v": console.log(VERSION); return;
    case "help": case "--help": case "-h": console.log(HELP); return;
    case "status": {
      const wi = rest.indexOf("--wait");
      process.exit(await status({ wait: wi >= 0 ? Math.min(300, Math.max(0, Number(rest[wi + 1]) || 30)) : 0, json: rest.includes("--json") }));
    }
    case "start": {
      if (!enrolled()) throw new Error("not enrolled; generate an install command in the dashboard");
      if (readStatus()?.state === "revoked") throw new Error("this device was removed from its account, so it cannot connect. Run `doroko uninstall`, or enroll again with a new install command from the dashboard");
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
      if (rest[0] === "reset") {
        if (!account.hasState() && !rest.includes("--forget")) { console.log("This device has no account key."); return; }
        if (rest.includes("--forget") && runningDaemon()) throw new Error("stop Doroko first, or it writes its settings down again: doroko stop");
        if (!rest.includes("--yes") && !rest.includes("-y") && !confirm("Forget this device's account key? Until a trusted browser of an account sets one again, any signed-in dashboard of its owner can reach it. Continue?")) { console.log("cancelled"); return; }
        account.reset();
        if (rest.includes("--forget")) peerruntime.replica().forget();
        console.log(rest.includes("--forget") ? "The settings it shared with your other devices are forgotten here too."
          : "Its settings (names, groups, TURN relays with their passwords, quiet hours, chat rules) go along to its next account. If that one is not yours, first run: doroko stop && doroko account reset --forget");
        console.log("Account key forgotten. Restart the daemon (doroko restart) so open sessions end.");
        return;
      }
      if (rest[0] === "trust") {
        if (!rest[1]) throw new Error("usage: doroko account trust <code>   (the code is shown in the dashboard when you add or authorize this device)");
        const t = account.trust(rest.slice(1).join(""));
        console.log(`Account key ${t.fingerprint}\nEnter this pairing code in the dashboard:\n\n     ${t.pairing}\n`);
        return;
      }
      if (rest[0] === "recover") {
        if (rest[1] === "--file") console.log(`Saved ${recoverToFile(rest.slice(2).join(" ") || undefined)}\nIt is encrypted: it brings your account back together with your recovery code. Keep the two apart.`);
        else if (rest[1] && rest[1] !== "--relays") throw new Error("usage: doroko account recover [--relays | --file [path]]   (your recovery code is typed in the browser, never here)");
        else await recoverToBrowser((x) => console.log(x), rest[1] === "--relays");
        return;
      }
      const s = account.status();
      if (!s.acct && "expect" in s && s.expect) {
        console.log(`Waiting for account key ${fingerprint(s.expect)}.\nEnter this pairing code in the dashboard: ${account.issuePairCode(s.expect)}`);
        return;
      }
      console.log(s.acct
        ? `This device belongs to the account key:
  ${s.fingerprint}
Post-quantum signatures: ${"pq" in s && s.pq ? "on" : "off (turn them on in the dashboard: Account → Account key)"}
In the dashboard, Account shows your account key's fingerprint: the two must match. Only browsers trusted for it can reach this device.
Recovery copy: ${hasCopy() ? "kept here. Lost all your browsers? Run: doroko account recover" : "not here yet; this device gets it when a trusted browser connects"}`
        : "This device belongs to no account yet. Doroko shows how to add it under Devices → Add device.");
      return;
    }
    case "mesh": {
      for (const d of peerruntime.replica().settings(rest)) {
        console.log(`${d.favorite ? "*" : " "} ${d.id}  ${d.name}${d.group ? " [" + d.group + "]" : ""}  ${fingerprint(d.pk)}`);
      }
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
