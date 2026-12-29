import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { platform, userInfo } from "node:os";
import { configDir } from "./paths.ts";

/**
 * A stable id for "this install on this machine" (machine id + OS account + Doroko's data folder), so re-running the install
 * here renews the same device on the server instead of adding a duplicate. Only a salted hash leaves the machine: it is bound
 * to the server (no cross-server tracking), the OS account and the data folder (two people, or two separate installs, on one
 * computer are two devices). Without a server it is bound to that. Not a secret and not proof of anything: the server
 * only uses it within the account that issued the install token, and never to take over a device that is online.
 */
export function machineHash(server: string | undefined, raw = rawMachineId(), place = configDir()): string {
  if (!raw) return "";
  let user = "";
  try { user = userInfo().username; } catch {}
  const where = platform() === "win32" ? place.toLowerCase() : place; // Windows paths are case-insensitive
  return createHash("sha256").update(`doroko-hw-v1\0${server ? new URL(server).origin : "no-server"}\0${user.toLowerCase()}\0${where}\0${raw.trim().toLowerCase()}`).digest("hex");
}

/** The OS's own machine id, or "" when it cannot be read (then the server simply adds a new device, as before). */
export function rawMachineId(): string {
  const ok = (s: string | undefined) => (s && /^[0-9A-Za-z-]{8,64}$/.test(s.trim()) ? s.trim() : "");
  try {
    if (platform() === "win32") {
      const r = spawnSync("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], { encoding: "utf8", timeout: 5000, windowsHide: true });
      return ok(/MachineGuid\s+REG_SZ\s+(\S+)/i.exec(r.stdout ?? "")?.[1]);
    }
    if (platform() === "darwin") {
      const r = spawnSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", timeout: 5000 });
      return ok(/"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(r.stdout ?? "")?.[1]);
    }
    for (const f of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      try { const v = ok(readFileSync(f, "utf8")); if (v) return v; } catch {}
    }
  } catch {}
  return "";
}
