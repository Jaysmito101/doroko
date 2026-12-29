import { createHash } from "node:crypto";
import type { TurnRelay } from "../shared/turn.ts";

/**
 * Credentials for Cloudflare's TURN service, made with the owner's TURN key (shared/turn.ts). Cloudflare lets them last two days at most, so
 * each device asks for new ones every few hours and keeps them in memory only. The API token goes to this one address and nowhere else.
 */
const TTL_S = 48 * 3600, RENEW_MS = 6 * 3600_000, LEFT_MS = 3600_000, RETRY_MS = 60_000, WAIT_MS = 5000;
type Login = { username: string; credential: string };
type Kept = { login?: Login; madeAt: number; failedAt: number; asking?: Promise<Login> };
const kept = new Map<string, Kept>();

const usable = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);

async function ask(r: TurnRelay): Promise<Login> {
  let res: Response;
  try {
    res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(r.username!)}/credentials/generate-ice-servers`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(WAIT_MS),
      headers: { authorization: `Bearer ${r.key}`, "content-type": "application/json" }, body: JSON.stringify({ ttl: TTL_S }),
    });
  } catch { throw new Error("This device could not reach Cloudflare. Try again."); }
  if ([400, 401, 403, 404].includes(res.status)) throw new Error("Cloudflare did not accept this TURN key. Check its ID and its own API token (not your account's API key).");
  if (!res.ok) throw new Error(`Cloudflare could not make a TURN credential (error ${res.status}). Try again later.`);
  const servers = [((await res.json().catch(() => null)) as { iceServers?: unknown } | null)?.iceServers].flat() as (Partial<Login> | null | undefined)[];
  const got = servers.find((s) => usable(s?.username) && usable(s?.credential)); // the addresses in the answer are not used: ours are fixed
  if (!got) throw new Error("Cloudflare's answer had no TURN credential in it.");
  return { username: got.username!, credential: got.credential! };
}

function entry(r: TurnRelay): Kept {
  const id = createHash("sha256").update(JSON.stringify([r.username, r.key])).digest("hex");
  let k = kept.get(id);
  if (!k) {
    if (kept.size >= 20) kept.clear();
    kept.set(id, k = { madeAt: 0, failedAt: 0 });
  }
  return k;
}
async function renew(r: TurnRelay, k: Kept, now: number): Promise<Login> {
  try {
    const login = await (k.asking ??= ask(r).finally(() => { k.asking = undefined; }));
    k.login = login; k.madeAt = now; k.failedAt = 0;
    return login;
  } catch (e) { k.failedAt = now; throw e; }
}

/** Working credentials, or null while Cloudflare gives none: the caller goes on without this relay. */
export async function cloudflareLogin(r: TurnRelay, now = Date.now()): Promise<Login | null> {
  const k = entry(r);
  if (k.login && now - k.madeAt < RENEW_MS) return k.login;
  if (now - k.failedAt >= RETRY_MS) try { return await renew(r, k, now); } catch { /* the ones from before may still do */ }
  return k.login && k.madeAt + TTL_S * 1000 - now > LEFT_MS ? k.login : null;
}
/** Throws, in words for the owner, when this key gives no credentials. */
export async function checkCloudflare(r: TurnRelay): Promise<void> { await renew(r, entry(r), Date.now()); }
