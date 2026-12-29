import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { siteUrl } from "../shared/setup.ts";
import { writeAtomic } from "./atomicfile.ts";
import { configDir, configPath } from "./paths.ts";

/**
 * `server`: missing on a device that uses none (`doroko setup`, `doroko server off`); then `app` is the address of the web app that set it up,
 * where it looks for updates, and `releases` the GitHub releases page with the builds, if not there too. Both only lead to what is signed.
 * `secret`: from before 0.5.15, when the server gave each device one. Used only until the device is authorized for its account.
 */
export type Config = { server?: string; deviceId: string; secret?: string; app?: string; releases?: string };
export type ServerConfig = Config & { server: string };

// Security: refuse cleartext transport to anything but loopback.
export function checkServer(raw: string): URL {
  const u = new URL(raw);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local))
    throw new Error("server URL must be https:// (http:// allowed for localhost only)");
  return u;
}

export const enrolled = () => existsSync(configPath());

export function loadConfig(): Config {
  if (!enrolled()) throw new Error("not enrolled; run `enroll` first");
  const c = JSON.parse(readFileSync(configPath(), "utf8")) as Config;
  if (c.server) checkServer(c.server);
  else delete c.server;
  c.app = siteUrl(c.app); c.releases = siteUrl(c.releases);
  return c;
}
export function saveConfig(c: Config) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeAtomic(configPath(), JSON.stringify(c));
}

export const hasServer = (c: Config): c is ServerConfig => !!c.server;
export const NO_SERVER = "this device uses no Doroko server";
export function serverOf(c: Config): string { if (!c.server) throw new Error(NO_SERVER); return c.server; }
/** Where the owner opens Doroko, ending in "/"; "" when this device was never told. */
export const appUrl = (c: Config) => c.server ? new URL(c.server).origin + "/" : c.app ? c.app + "/" : "";
