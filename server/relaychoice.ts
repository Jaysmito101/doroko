import type { Session } from "./auth.ts";
import { config } from "./config.ts";
import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import { hit } from "./ratelimit.ts";
import { sawActivity } from "./usage.ts";

/**
 * Whether this server itself may carry an account's sealed channels (server/relay.ts). The owner turns it on (Account → Relay); no row is
 * off. An account's own TURN servers are its devices' business (shared/turn.ts): this server never hears of them.
 */
db.run("CREATE TABLE IF NOT EXISTS account_relay (user_id TEXT PRIMARY KEY REFERENCES account_keys(user_id) ON DELETE CASCADE, at INTEGER NOT NULL)");
export const relayOn = (userId: string) => config.relay && !!db.query("SELECT 1 FROM account_relay WHERE user_id = ?").get(userId);

export async function handleRelayChoice(req: Request, s: Session, ip = ""): Promise<Response> {
  if (req.method === "GET") return json({ on: relayOn(s.userId), allowed: config.relay });
  if (!hit(`relay-choice:${s.userId}`, 30, 15 * 60_000)) return err(429, "too many changes; try again later");
  const b = await readJson(req);
  if (typeof b?.on !== "boolean") return err(400, "invalid request");
  if (b.on && !config.relay) return err(403, "this server does not relay traffic");
  if (b.on === relayOn(s.userId)) return json({ ok: true });
  if (b.on) db.query("INSERT OR REPLACE INTO account_relay (user_id, at) VALUES (?, ?)").run(s.userId, Date.now());
  else db.query("DELETE FROM account_relay WHERE user_id = ?").run(s.userId);
  sawActivity(s.userId, b.on ? "server_relay_on" : "server_relay_off", ip);
  return json({ ok: true });
}
