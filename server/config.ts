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

/** Usage statistics (server/usage.ts): both or neither, so a typo does not go unnoticed. */
function umami(): { url: string; website: string; waitMs?: number } | null {
  const at = process.env.DOROKO_UMAMI_URL?.trim(), website = process.env.DOROKO_UMAMI_WEBSITE?.trim();
  if (!at && !website) return null;
  let url: URL | null = null;
  try { url = new URL(at ?? ""); } catch { /* said below */ }
  const local = !!url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !(local && url.protocol === "http:")) || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(website ?? "")) {
    console.error("Usage statistics are off: DOROKO_UMAMI_URL must be an https:// address and DOROKO_UMAMI_WEBSITE the website ID.");
    return null;
  }
  return { url: url.origin + url.pathname.replace(/\/$/, ""), website: website! };
}

export const config = {
  publicUrl,
  origin: publicUrl.origin,
  https: publicUrl.protocol === "https:",
  // Bind to loopback by default; put a TLS-terminating reverse proxy in front.
  host: process.env.DOROKO_HOST ?? "127.0.0.1",
  port: Number(process.env.DOROKO_PORT ?? process.env.PORT ?? 8787),
  // Whether accounts may let this server carry their sealed traffic when WebRTC cannot connect (Account → Relay; off per account until turned on). 0 forbids it.
  relay: process.env.DOROKO_RELAY !== "0",
  trustProxy: process.env.DOROKO_TRUST_PROXY === "1",
  // How many times one address may try to enroll a device per 15 minutes (a guard against guessing install tokens); raise it for a large rollout from one address.
  redeemLimit: Math.min(1000, Math.max(1, Math.floor(Number(process.env.DOROKO_REDEEM_LIMIT) || 10))),
  umami: umami(),
  ipGeolocation: process.env.DOROKO_IP_GEOLOCATION !== "0",
  dataDir: resolve(process.env.DOROKO_DATA ?? "./data"),
  distDir: resolve(process.env.DOROKO_DIST ?? "./dist"),
  // Oldest daemon protocol accepted. Raise it (DOROKO_MIN_DAEMON_PROTOCOL) to force every daemon to update before it can connect.
  minDaemonProtocol: Math.max(MIN_PEER_PROTOCOL, Number(process.env.DOROKO_MIN_DAEMON_PROTOCOL) || 0),
  enrollTtlMs: 15 * 60_000,
  // Retention of each device's synced log: newest N entries, and nothing older than D days (0 = no age limit).
};

mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
try { chmodSync(config.dataDir, 0o700); } catch {}
