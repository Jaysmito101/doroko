import { chmodSync, renameSync, writeFileSync } from "node:fs";

const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Renames `from` over `to`. On Windows a rename over a file another process has open (an antivirus scan, a backup, an indexer, a reader)
 * fails for a moment with EPERM, EBUSY or EACCES; that is retried for up to about 3 seconds instead of failing the work that saved it.
 */
export function renameRetrying(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || !BUSY.has(code) || attempt >= 30) throw error;
      Bun.sleepSync(Math.min(10 * (attempt + 1), 200));
    }
  }
}

/** Writes a private (0600) file atomically: readers see the old or the new content, never half of it. */
export function writeAtomic(path: string, data: string | Uint8Array) {
  const temp = `${path}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch {}
  renameRetrying(temp, path);
}
