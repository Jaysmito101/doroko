import { mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { homedir, hostname, platform, arch } from "node:os";
import { join } from "node:path";
import { HEARTBEAT_MS } from "../shared/protocol.ts";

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
  let attempt = 0;

  const connect = () => {
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${cfg.deviceId}.${cfg.secret}` } } as any);
    let beat: ReturnType<typeof setInterval> | undefined;
    ws.onopen = () => {
      attempt = 0;
      ws.send(JSON.stringify({ t: "hello", version: VERSION, hostname: hostname().slice(0, 128), os: platform(), arch: arch() }));
      beat = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ t: "beat" })), HEARTBEAT_MS);
    };
    ws.onclose = () => {
      clearInterval(beat);
      // Exponential backoff with jitter, capped at 60s.
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6)) * (0.5 + Math.random() / 2);
      setTimeout(connect, delay);
    };
    ws.onerror = () => {}; // onclose handles reconnect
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
