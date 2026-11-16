import { mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { homedir, hostname, platform, arch } from "node:os";
import { join } from "node:path";
import { HEARTBEAT_MS, parseServerMsg } from "../shared/protocol.ts";
import { Logger } from "./log.ts";

const VERSION = "0.1.0";

type Config = { server: string; deviceId: string; secret: string };

function configDir(): string {
  if (platform() === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Doroko");
  if (platform() === "darwin") return join(homedir(), "Library", "Application Support", "Doroko");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "doroko");
}
const configPath = () => join(configDir(), "config.json");

// Security: refuse cleartext transport to anything but loopback.
function checkServer(raw: string): URL {
  const u = new URL(raw);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local))
    throw new Error("server URL must be https:// (http:// allowed for localhost only)");
  return u;
}

function loadConfig(): Config {
  if (!existsSync(configPath())) throw new Error("not enrolled; run `enroll` first");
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
  });
  if (!res.ok) throw new Error(`enrollment rejected (${res.status})`);
  const { deviceId, secret } = (await res.json()) as { deviceId: string; secret: string };
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), JSON.stringify({ server, deviceId, secret } satisfies Config), { mode: 0o600 });
  try { chmodSync(configPath(), 0o600); } catch {}
  console.log("enrolled");
}

function run() {
  const cfg = loadConfig();
  const wsUrl = cfg.server.replace(/^http/, "ws") + "/ws/device";
  const logger = new Logger(configDir());
  let attempt = 0;
  let ws: WebSocket | null = null;
  let inflightAt = 0;

  // Last-resort crash handling: record the reason, then exit non-zero so the OS supervisor restarts us.
  const die = (what: string) => (e: unknown) => { logger.error(`${what}: ${e instanceof Error ? e.stack : e}`); setTimeout(() => process.exit(1), 100); };
  process.on("uncaughtException", die("uncaughtException"));
  process.on("unhandledRejection", die("unhandledRejection"));
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => { logger.info(`received ${sig}, shutting down`); setTimeout(() => process.exit(0), 100); });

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

  logger.info(`daemon ${VERSION} starting (${platform()}/${arch()}), pid ${process.pid}`);

  const connect = () => {
    const sock = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${cfg.deviceId}.${cfg.secret}` } } as any);
    ws = sock;
    let beat: ReturnType<typeof setInterval> | undefined;
    sock.onopen = () => {
      attempt = 0; inflightAt = 0;
      sock.send(JSON.stringify({ t: "hello", version: VERSION, hostname: hostname().slice(0, 128), os: platform(), arch: arch() }));
      beat = setInterval(() => sock.readyState === 1 && sock.send(JSON.stringify({ t: "beat" })), HEARTBEAT_MS);
    };
    sock.onmessage = (ev) => {
      const m = parseServerMsg(ev.data);
      if (!m) return;
      if (m.t === "welcome") { logger.info("connected"); logger.resync(m.lastSeq); inflightAt = 0; flush(); }
      else { logger.ack(m.seq); inflightAt = 0; flush(); }
    };
    sock.onclose = (ev) => {
      clearInterval(beat);
      if (ws === sock) ws = null;
      if (ev.code === 4001) { // revoked from the dashboard: stop for good (exit 0 => supervisor won't restart)
        logger.warn("device revoked by server; exiting");
        return void setTimeout(() => process.exit(0), 200);
      }
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6)) * (0.5 + Math.random() / 2);
      logger.warn(`disconnected (code ${ev.code}); retry in ${Math.round(delay / 1000)}s`);
      setTimeout(connect, delay);
    };
    sock.onerror = () => {}; // onclose handles reconnect
  };
  connect();
}

const [cmd, ...rest] = Bun.argv.slice(2);
try {
  if (cmd === "enroll") {
    const i = rest.indexOf("--server");
    await enroll(rest[i + 1] ?? "");
  } else if (cmd === "run") run();
  else if (cmd === "version") console.log(VERSION);
  else { console.log("usage: doroko-daemon <enroll --server URL | run | version>"); process.exit(1); }
} catch (e) {
  console.error("error:", e instanceof Error ? e.message : e);
  process.exit(1);
}
