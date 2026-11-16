import { existsSync, readFileSync } from "node:fs";
import { configPath } from "./paths.ts";

export type Config = { server: string; deviceId: string; secret: string };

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
  checkServer(c.server);
  return c;
}
