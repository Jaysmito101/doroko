import type { RelayChoice } from "../shared/turn.ts";
import type { Session } from "./auth.ts";
import { config } from "./config.ts";
import { err, json, readJson } from "./http.ts";
import { forgetLegacyRelay, legacyRelayAt } from "./legacy.ts";
import { hit } from "./ratelimit.ts";
import { sawActivity } from "./usage.ts";

/**
 * Whether this server itself may carry an account's sealed channels (server/relay.ts). The owner decides (Account → Relay) and their
 * devices keep the choice; here it is only remembered while the server runs, from the first device or browser that says it. The latest
 * choice counts. An account's own TURN servers are its devices' business (shared/turn.ts): this server never hears of them.
 */
const choices = new Map<string, RelayChoice>();
export const relayChoice = (userId: string): RelayChoice => choices.get(userId) ?? { on: legacyRelayAt(userId) > 0, at: legacyRelayAt(userId) };
export const relayOn = (userId: string) => config.relay && relayChoice(userId).on;
/** Returns whether it changed what counts. */
export function noteRelayChoice(userId: string, c: RelayChoice): boolean {
  const had = relayChoice(userId);
  if (c.at <= had.at || c.at > Date.now() + 5 * 60_000) return false;
  choices.set(userId, { on: c.on, at: c.at });
  if (!c.on) forgetLegacyRelay(userId); // or a restart would bring the old choice back
  return c.on !== had.on;
}

export async function handleRelayChoice(req: Request, s: Session, ip = ""): Promise<Response> {
  const now = () => json({ ...relayChoice(s.userId), on: relayOn(s.userId), allowed: config.relay });
  if (req.method === "GET") return now();
  if (!hit(`relay-choice:${s.userId}`, 30, 15 * 60_000)) return err(429, "too many changes; try again later");
  const b = await readJson(req);
  if (typeof b?.on !== "boolean") return err(400, "invalid request");
  if (b.on && !config.relay) return err(403, "this server does not relay traffic");
  if (noteRelayChoice(s.userId, { on: b.on, at: Math.max(Date.now(), relayChoice(s.userId).at + 1) })) sawActivity(s.userId, b.on ? "server_relay_on" : "server_relay_off", ip);
  return now();
}
