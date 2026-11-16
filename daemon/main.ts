import { mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { hostname, platform, arch } from "node:os";
import { join } from "node:path";
import { HEARTBEAT_MS, parseServerMsg } from "../shared/protocol.ts";
import { Logger, readLogEntries } from "./log.ts";
import { configDir, configPath } from "./paths.ts";
import { handleRpc } from "./rpc.ts";
import { isInstalledBinary, serviceInstalled, spawnDetached, startDaemon, stopDaemon, uninstall } from "./service.ts";
import { readStatus, runningDaemon, writeStatus, type DaemonStatus } from "./status.ts";

export const VERSION = "0.2.0";

type Config = { server: string; deviceId: string; secret: string };

// Security: refuse cleartext transport to anything but loopback.
function checkServer(raw: string): URL {
  const u = new URL(raw);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local))
    throw new Error("server URL must be https:// (http:// allowed for localhost only)");
  return u;
}

const enrolled = () => existsSync(configPath());
function loadConfig(): Config {
  if (!enrolled()) throw new Error("not enrolled; run `enroll` first");
  const c = JSON.parse(readFileSync(configPath(), "utf8")) as Config;
  checkServer(c.server);
  return c;
}

async function enroll(serverArg: string) {
  const server = checkServer(serverArg).origin;
  const tok = process.env.DOROKO_TOKEN; // via env, never argv (argv is visible to other local users)
  if (!tok) throw new Error("DOROKO_TOKEN not set");
  const res = await fetch(`${server}/api/enroll/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: tok, name: hostname().slice(0, 64) || "device", os: platform(), arch: arch() }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`enrollment rejected (${res.status})`);
  const { deviceId, secret } = (await res.json()) as { deviceId: string; secret: string };
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), JSON.stringify({ server, deviceId, secret } satisfies Config), { mode: 0o600 });
  try { chmodSync(configPath(), 0o600); } catch {}
  rmSync(join(configDir(), "status.json"), { force: true }); // a fresh enrollment clears any old "removed" marker
  console.log("enrolled with " + server);
}

// After this many failed connection attempts in a row the process restarts itself. In the field a long-running
// process kept failing instantly (code 1006) for 10+ minutes while a freshly started copy of the same binary
// connected in 200ms, so a clean process is the most reliable recovery.
const RECYCLE_AFTER_FAILURES = 4;
const REMOVED_MSG = "This device was removed from the server, so its access no longer works. Run `doroko uninstall` to clean up, or generate a new install command in the dashboard to enroll again.";

/** Restart this process: exit non-zero so the OS service restarts us, or re-launch ourselves if unsupervised. */
function recycle() {
  if (process.env.DOROKO_UNSUPERVISED === "1") { try { spawnDetached(); } catch {} setTimeout(() => process.exit(0), 400); }
  else setTimeout(() => process.exit(75), 400);
}

// ---------------- the daemon (foreground; started by the OS service or `doroko start`) ----------------
function run() {
  const cfg = loadConfig();
  const wsUrl = cfg.server.replace(/^http/, "ws") + "/ws/device";
  const logger = new Logger(configDir());
  let attempt = 0;
  let ws: WebSocket | null = null;
  let inflightAt = 0;

  const status: DaemonStatus = { pid: process.pid, version: VERSION, state: "starting", startedAt: Date.now(), since: Date.now(), updatedAt: 0, lastError: "", attempt: 0, nextRetryAt: 0 };
  const setStatus = (patch: Partial<DaemonStatus>) => {
    if (patch.state && patch.state !== status.state) status.since = Date.now();
    Object.assign(status, patch, { updatedAt: Date.now() });
    writeStatus(status);
  };
  setStatus({});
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
  logger.onEntry = flush;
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
    sock.onopen = () => {
      inflightAt = 0;
      sock.send(JSON.stringify({ t: "hello", version: VERSION, hostname: hostname().slice(0, 128), os: platform(), arch: arch() }));
      beat = setInterval(() => sock.readyState === 1 && sock.send(JSON.stringify({ t: "beat" })), HEARTBEAT_MS);
    };
    sock.onmessage = (ev) => {
      const m = parseServerMsg(ev.data);
      if (!m) return;
      if (m.t === "welcome") { welcomed = true; attempt = 0; setStatus({ state: "connected", lastError: "", attempt: 0 }); logger.info("connected"); logger.resync(m.lastSeq); inflightAt = 0; flush(); }
      else if (m.t === "ack") { logger.ack(m.seq); inflightAt = 0; flush(); }
      else if (m.t === "rpc") {
        handleRpc(logger, m.method, m.params).then((r) => {
          if (sock.readyState === 1) sock.send(JSON.stringify({ t: "rpc_res", id: m.id, ...r }));
        });
      }
    };
    sock.onclose = (ev) => {
      clearInterval(beat);
      if (ws === sock) ws = null;
      if (ev.code === 4001) return removedFromServer(); // removed in the dashboard while connected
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
  if (opts.json) { console.log(JSON.stringify({ version: VERSION, running: !!st && !revoked, state: st?.state ?? "stopped", lastError: st?.lastError ?? "", server: cfg.server, deviceId: cfg.deviceId })); return connected ? 0 : revoked ? 3 : 2; }
  console.log(`Doroko ${VERSION}`);
  console.log(`  Daemon   ${st && !revoked ? `running (pid ${st.pid}, up ${ago(st.startedAt)})` : revoked ? "stopped (the server removed this device)" : "NOT RUNNING"}${serviceInstalled() ? "" : isInstalledBinary() ? "  [no system service installed]" : ""}`);
  console.log(`  Link     ${describe(st)}`);
  console.log(`  Server   ${cfg.server}`);
  if (!connected && !revoked) console.log(`  Reach    ${await probeServer(cfg.server)}`);
  if (st?.lastError) console.log(`  Problem  ${st.lastError}`);
  console.log(`  Device   ${cfg.deviceId}`);
  console.log(`  Data     ${configDir()}`);
  if (revoked) console.log("\nThis machine is no longer connected to the dashboard.\n  Clean up:   doroko uninstall\n  Or enroll again with a new install command from the dashboard.");
  else if (!connected) console.log(`\nSee what happened:  doroko logs${st ? "" : "\nStart it:            doroko start"}`);
  return connected ? 0 : revoked ? 3 : 2;
}

async function logs(args: string[]) {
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

const HELP = `doroko ${VERSION}: Doroko device daemon and CLI

  doroko                    make sure the daemon is running, then show its status
  doroko status [--wait S]  connection state (--wait S: wait up to S seconds to connect; --json for scripts)
  doroko start | stop | restart
  doroko logs [-f] [-n N]   daemon log (-f to follow)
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
  try { await main(); }
  catch (e) { console.error("error:", e instanceof Error ? e.message : e); process.exit(1); }
}
