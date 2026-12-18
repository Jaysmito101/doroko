import { mkdirSync, chmodSync } from "node:fs";
import { resolve } from "node:path";
import { MIN_PEER_PROTOCOL } from "../shared/version.ts";

const publicUrl = new URL(process.env.DOROKO_PUBLIC_URL ?? "http://localhost:8787");
const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(publicUrl.hostname);
// Security: never run on a non-local origin without TLS.
if (publicUrl.protocol !== "https:" && !isLocal) {
  console.error("FATAL: DOROKO_PUBLIC_URL must be https:// unless it points at localhost.");
  process.exit(1);
}

export const config = {
  publicUrl,
  origin: publicUrl.origin,
  secureCookies: publicUrl.protocol === "https:",
  // Bind to loopback by default; put a TLS-terminating reverse proxy in front.
  host: process.env.DOROKO_HOST ?? "127.0.0.1",
  port: Number(process.env.DOROKO_PORT ?? process.env.PORT ?? 8787),
  trustProxy: process.env.DOROKO_TRUST_PROXY === "1",
  // How many times one address may try to enroll a device per 15 minutes (a guard against guessing install tokens); raise it for a large rollout from one address.
  redeemLimit: Math.min(1000, Math.max(1, Math.floor(Number(process.env.DOROKO_REDEEM_LIMIT) || 10))),
  ipGeolocation: process.env.DOROKO_IP_GEOLOCATION !== "0",
  dataDir: resolve(process.env.DOROKO_DATA ?? "./data"),
  distDir: resolve(process.env.DOROKO_DIST ?? "./dist"),
  // Oldest daemon protocol accepted. Raise it (DOROKO_MIN_DAEMON_PROTOCOL) to force every daemon to update before it can connect.
  minDaemonProtocol: Math.max(MIN_PEER_PROTOCOL, Number(process.env.DOROKO_MIN_DAEMON_PROTOCOL) || 0),
  sessionAbsoluteMs: 12 * 3600_000,
  sessionIdleMs: 30 * 60_000,
  enrollTtlMs: 15 * 60_000,
  // Retention of each device's synced log: newest N entries, and nothing older than D days (0 = no age limit).
  logKeep: Math.min(Math.max(Number(process.env.DOROKO_LOG_KEEP) || 5000, 100), 100_000),
  logDays: Math.min(Math.max(Number.isFinite(Number(process.env.DOROKO_LOG_DAYS)) && process.env.DOROKO_LOG_DAYS !== undefined ? Number(process.env.DOROKO_LOG_DAYS) : 30, 0), 3650),
};

mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
try { chmodSync(config.dataDir, 0o700); } catch {}
