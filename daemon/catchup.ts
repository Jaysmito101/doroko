import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomicfile.ts";
import type { Identity } from "./identity.ts";
import { configDir } from "./paths.ts";

/**
 * When a browser or device is removed, the others change the secret they find each other with on the relays (daemon/meeting.ts). Whoever was
 * off or closed just then still has the old one. For them there is a second secret, which only the two have: two devices work theirs out from
 * their own keys, and a browser is given one by each device while they are connected. The removed one has none of these.
 *
 * It only sets up a channel, with the same signed handshake as always. The list of removed keys and the new secret come over that channel. A
 * device listens this way only for those that may have missed the change, and never for one that was removed.
 */
type Kept = { v: 1; /** Which secret is in use (a hash of it), and since when: 0 for the first one this device had. */ tag: string; since: number;
  /** Browsers that were given a secret here, and which one was in use when they were last connected. */ browsers: Record<string, { tag: string; at: number }>;
  /** The relays in use when this device was last connected to each of the others. */ relays: Record<string, string[]> };
/** A device seen this long after the change has heard of it. */
const HEARD_MS = 10 * 60_000;
const KEEP_MS = 180 * 86400_000, MOST = 16, DAY_MS = 86400_000;
const file = () => join(configDir(), "catchup.json");
let kept: Kept | undefined;
function state(): Kept {
  if (kept) return kept;
  try { const j = JSON.parse(readFileSync(file(), "utf8")); if (j?.v === 1 && typeof j.tag === "string" && j.browsers && j.relays) return kept = j as Kept; } catch { /* none yet */ }
  return kept = { v: 1, tag: "", since: 0, browsers: {}, relays: {} };
}
const save = () => { mkdirSync(configDir(), { recursive: true, mode: 0o700 }); writeAtomic(file(), JSON.stringify(state())); };

export const between = (me: Identity, peer: string) => me.between(peer, "catchup");
export const keyFor = (me: Identity, browser: string) => me.own("catchup|" + browser);

/** The secret in use now. */
export function uses(secret: string, now = Date.now()) {
  const s = state(), tag = createHash("sha256").update("doroko-meet-tag|" + secret).digest("hex").slice(0, 16);
  if (s.tag === tag) return;
  s.since = s.tag ? now : 0; s.tag = tag;
  save();
}
/** A browser is connected and has the secret in use, and its own for later. */
export function gave(browser: string, now = Date.now()) {
  const s = state(), had = s.browsers[browser];
  if (had?.tag === s.tag && now - had.at < DAY_MS) return;
  s.browsers[browser] = { tag: s.tag, at: now };
  for (const [pk, b] of Object.entries(s.browsers)) if (now - b.at > KEEP_MS) delete s.browsers[pk];
  save();
}
/** Connected to that device now, with these relays in use. */
export function metOn(dev: string, relays: string[]) {
  const s = state();
  if (s.relays[dev]?.join() === relays.join()) return;
  s.relays[dev] = relays;
  save();
}
export const relaysOf = (dev: string): string[] => state().relays[dev] ?? [];

/** The secrets to be found with by those that may not know the one in use, the latest seen first. `seen`: when a device was last up, if that is known. */
export function listenFor(me: Identity, devices: { pk: string; seen?: number }[], removed: string[], now = Date.now()): string[] {
  const s = state();
  if (!s.since) return []; // it never changed
  const missed = devices.filter((d) => !removed.includes(d.pk) && (d.seen ?? 0) < s.since + HEARD_MS).map((d) => ({ at: d.seen ?? 0, secret: () => between(me, d.pk) }));
  const closed = Object.entries(s.browsers).filter(([pk, b]) => !removed.includes(pk) && b.tag !== s.tag && now - b.at < KEEP_MS).map(([pk, b]) => ({ at: b.at, secret: () => keyFor(me, pk) }));
  return [...missed.sort((a, b) => b.at - a.at).slice(0, MOST), ...closed.sort((a, b) => b.at - a.at).slice(0, MOST)].map((x) => x.secret());
}
/** For tests. */
export const _reset = () => { kept = undefined; };
