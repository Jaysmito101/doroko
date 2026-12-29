import { readFileSync, writeFileSync } from "node:fs";
import { renameRetrying } from "./atomicfile.ts";
import { join } from "node:path";
import { configDir } from "./paths.ts";

/** What the running daemon last reported about itself. Read by the CLI (`doroko status`) and the installers. */
export type DaemonStatus = {
  pid: number;
  version: string;
  state: "starting" | "connecting" | "connected" | "disconnected" | "stopping" | "revoked" | "updating";
  startedAt: number;      // process start
  since: number;          // when `state` last changed
  updatedAt: number;      // last write (staleness check)
  lastError: string;      // most recent connection problem, "" if none
  attempt: number;        // reconnect attempts since last success
  nextRetryAt: number;    // 0 when not waiting to retry
  serverVersion: string;  // what the server reported on connect ("" = unknown / older server)
  serverProtocol: number; // 0 = not connected yet
  relays?: string;        // on a device without a server: how the relays it is found through are doing
  latest: string;         // newest daemon version the server offers ("" = unknown)
};

const file = () => join(configDir(), "status.json");

// The running daemon owns one live status object; anything in the process can patch it (it is persisted on each change).
let live: DaemonStatus | null = null;
export function initStatus(s: DaemonStatus) { live = s; patchStatus({}); }
export function patchStatus(patch: Partial<DaemonStatus>) {
  if (!live) return;
  if (patch.state && patch.state !== live.state) live.since = Date.now();
  Object.assign(live, patch, { updatedAt: Date.now() });
  writeStatus(live);
}

export function writeStatus(s: DaemonStatus) {
  try {
    const tmp = file() + ".tmp";
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    renameRetrying(tmp, file()); // atomic: readers never see a torn file
  } catch {} // status is best-effort; never crash the daemon over it
}

export function readStatus(): DaemonStatus | null {
  try {
    const s = JSON.parse(readFileSync(file(), "utf8"));
    return s && typeof s.pid === "number" && typeof s.state === "string" ? (s as DaemonStatus) : null;
  } catch { return null; }
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The running daemon, if its status file is fresh and its pid is alive. */
export function runningDaemon(): DaemonStatus | null {
  const s = readStatus();
  if (!s || !pidAlive(s.pid)) return null;
  return Date.now() - s.updatedAt < 90_000 ? s : null;
}
