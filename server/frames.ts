import type { PqEnvelope } from "../shared/pqc.ts";

/**
 * Relaying the encrypted stream frames between two of an account's devices (daemon/tunnel.ts). The server never reads a frame: it checks
 * that sender and receiver belong to the same account, spends the sender's traffic budget, and passes it on. A frame is never quietly
 * dropped for being too much (that would corrupt the stream inside): the sender is disconnected instead and its streams restart cleanly.
 */
export type FrameTarget = { send(data: string): number; getBufferedAmount(): number };
export type FrameDeps = {
  ownerOf(deviceId: string): number | null;
  target(deviceId: string): FrameTarget | undefined;
  now?: () => number;
};
export type FrameResult = "sent" | "denied" | "offline" | "too-much";

const RATE_BYTES_PER_S = 16 * 1024 * 1024;   // sustained, per sending device
const BURST_BYTES = 32 * 1024 * 1024;
const MAX_QUEUED_AT_TARGET = 16 * 1024 * 1024;
const OWNER_TTL_MS = 30_000;

export function makeFrameRelay(deps: FrameDeps) {
  const now = deps.now ?? Date.now;
  const buckets = new Map<string, { tokens: number; at: number }>();
  const owners = new Map<string, { owner: number | null; at: number }>();
  const owner = (id: string) => {
    const t = now(), c = owners.get(id);
    if (c && t - c.at < OWNER_TTL_MS) return c.owner;
    const o = deps.ownerOf(id);
    owners.set(id, { owner: o, at: t });
    return o;
  };
  return {
    relay(from: string, to: string, env: PqEnvelope): FrameResult {
      if (from === to) return "denied";
      const a = owner(from), b = owner(to);
      if (a === null || a !== b) return "denied"; // not the same account: not even a hint that the other device exists
      const size = env.ct.length + 120;
      const t = now(), bucket = buckets.get(from) ?? { tokens: BURST_BYTES, at: t };
      bucket.tokens = Math.min(BURST_BYTES, bucket.tokens + ((t - bucket.at) / 1000) * RATE_BYTES_PER_S);
      bucket.at = t;
      buckets.set(from, bucket);
      if (bucket.tokens < size) return "too-much";
      const target = deps.target(to);
      if (!target) return "offline";
      if (target.getBufferedAmount() > MAX_QUEUED_AT_TARGET) return "too-much";
      bucket.tokens -= size;
      target.send(JSON.stringify({ t: "pf", from, env }));
      return "sent";
    },
    /** A device went away or was removed: forget what was cached about it. */
    forget(deviceId: string) { owners.delete(deviceId); buckets.delete(deviceId); },
  };
}
