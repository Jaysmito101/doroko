import { validIceServers, type RtcIceServer } from "../shared/rtcrpc.ts";
import { readCachedSchedule, writeCachedSchedule } from "./chats-cache.ts";

/**
 * This browser's copy of the owner's TURN relays, with working credentials (web/turn.ts keeps it fresh): it needs them before it reaches
 * any device. Encrypted at rest like its other copies, and gone when it signs out.
 */
const COPY = "@turn";
export async function turnCopy(): Promise<{ ice: RtcIceServer[]; savedAt: number }> {
  const c = await readCachedSchedule<unknown>(COPY);
  return { ice: validIceServers(c?.value ?? undefined) ?? [], savedAt: c?.savedAt ?? 0 };
}
/** Returns whether anything changed. */
export async function saveTurnCopy(v: unknown): Promise<boolean> {
  const ice = Array.isArray(v) ? validIceServers(v) : null;
  if (!ice) return false;
  const before = JSON.stringify((await turnCopy()).ice);
  await writeCachedSchedule(COPY, ice);
  return JSON.stringify(ice) !== before;
}
