import { createHash, createHmac } from "node:crypto";
import type { RtcIceServer } from "../shared/rtcrpc.ts";
import type { TurnRelay, TurnView } from "../shared/turn.ts";
import { cloudflareLogin } from "./cloudflareturn.ts";

/** Between devices a credential is made for each connection; a browser keeps its copy until it next reaches a device. */
export const DEVICE_TTL_S = 3600, BROWSER_TTL_S = 7 * 86400;
const MAX_SERVERS = 6; // what one connection takes (shared/rtcrpc.ts validIceServers)

export const turnViews = (relays: Map<string, TurnRelay>): TurnView[] =>
  [...relays].map(([id, { key: _, ...r }]) => ({ id, ...r })).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));

/** The relays with working credentials, which for a shared secret last `ttl` seconds. One of Cloudflare's is left out while there are none for it. */
export async function turnServers(relays: Map<string, TurnRelay>, ttl: number, now = Date.now()): Promise<RtcIceServer[]> {
  const all = await Promise.all(turnViews(relays).map(async ({ id }): Promise<RtcIceServer[]> => {
    const r = relays.get(id)!;
    if (r.kind === "cloudflare") { const login = await cloudflareLogin(r, now); return login ? r.urls.map((urls) => ({ urls, ...login })) : []; }
    if (r.kind === "static") return r.urls.map((urls) => ({ urls, username: r.username!, credential: r.key }));
    const username = `${Math.floor(now / 1000) + ttl}:${createHash("sha256").update("turn:" + id).digest("hex").slice(0, 16)}`; // nothing about the account in the relay's log
    const credential = createHmac("sha1", r.key).update(username).digest("base64");
    return r.urls.map((urls) => ({ urls, username, credential }));
  }));
  return all.flat().slice(0, MAX_SERVERS);
}
