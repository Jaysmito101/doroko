import { MAX_SEALED, RECOVERY_MINUTES } from "../shared/recovery.ts";

/**
 * Recovery copies on their way from one of the owner's devices to a new browser (`doroko account recover`, shared/recovery.ts): sealed with
 * a code this server never sees, in memory for a few minutes, and gone once fetched.
 */
type Offer = { device: string; sealed: string; until: number };
const offers = new Map<string, Offer>(), MAX_OFFERS = 500;
const ID = /^[0-9a-f]{64}$/;
function prune(now: number) { for (const [id, o] of offers) if (o.until <= now) offers.delete(id); }
setInterval(() => prune(Date.now()), 60_000).unref();

export const isOffer = (id: unknown, sealed: unknown): boolean => typeof id === "string" && ID.test(id) && typeof sealed === "string" && sealed.length <= MAX_SEALED && /^[A-Za-z0-9+/]{40,}={0,2}$/.test(sealed);
/** One at a time per device. False when too many are waiting. */
export function offer(device: string, id: string, sealed: string, now = Date.now()): boolean {
  prune(now);
  for (const [k, o] of offers) if (o.device === device) offers.delete(k);
  if (offers.size >= MAX_OFFERS || offers.has(id)) return false;
  offers.set(id, { device, sealed, until: now + RECOVERY_MINUTES * 60_000 });
  return true;
}
export function take(id: unknown, now = Date.now()): string | null {
  prune(now);
  const o = typeof id === "string" ? offers.get(id) : undefined;
  if (o) offers.delete(id as string);
  return o?.sealed ?? null;
}
