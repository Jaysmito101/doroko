import { existsSync } from "node:fs";
import { platform } from "node:os";

export type Drive = { path: string; kind: "fixed" | "removable" | "network" | "optical" | "unknown" };

/**
 * Windows drive letters. Uses GetLogicalDrives (a bitmask, touches no disk) rather than probing A:..Z: with the
 * filesystem, which can block for many seconds on a disconnected network drive or empty card reader.
 */
export function listDrives(): Drive[] {
  if (platform() !== "win32") return [];
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { dlopen, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const k = dlopen("kernel32.dll", {
      GetLogicalDrives: { args: [], returns: "u32" },
      GetDriveTypeW: { args: ["ptr"], returns: "u32" },
    });
    const mask = k.symbols.GetLogicalDrives() as number;
    const out: Drive[] = [];
    for (let i = 0; i < 26; i++) {
      if (!(mask & (1 << i))) continue;
      const path = String.fromCharCode(65 + i) + ":\\";
      const t = k.symbols.GetDriveTypeW(ptr(Buffer.from(path + "\0", "utf16le"))) as number;
      out.push({ path, kind: t === 3 ? "fixed" : t === 2 ? "removable" : t === 4 ? "network" : t === 5 ? "optical" : "unknown" });
    }
    if (out.length) return out;
  } catch {}
  // Fallback (FFI unavailable): probe fixed-looking letters only.
  const out: Drive[] = [];
  for (let i = 2; i < 26; i++) { const path = String.fromCharCode(65 + i) + ":\\"; if (existsSync(path)) out.push({ path, kind: "unknown" }); }
  return out;
}
