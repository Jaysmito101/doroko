import { createHmac, randomBytes } from "node:crypto";
import type { Session } from "./auth.ts";
import { audit } from "./audit.ts";
import { config } from "./config.ts";
import { sha256 } from "./crypto.ts";
import { db } from "./db.ts";
import { err, json, readJson } from "./http.ts";
import { hit } from "./ratelimit.ts";
import { open, seal } from "./secrets.ts";

/**
 * TURN relays an account owner set up (Account → Relay), for when a browser and a device, or two devices, cannot reach each other directly.
 * TURN is a generic relay: it forwards DTLS packets it cannot read, and Doroko encrypts again inside them. An account can also let this
 * server carry its sealed channels as a last resort (server/relay.ts); with neither, two ends connect directly or not at all.
 *
 * Two kinds of entry:
 *   static  a fixed username and password for the TURN server
 *   secret  the TURN server's shared secret (coturn `use-auth-secret`, the "TURN REST API"): a credential valid for an hour is made for
 *           each request, with no account details in it
 * Passwords and secrets are encrypted at rest and never sent back to the dashboard; the owner's own browsers and devices get the working
 * credentials (they need them to connect).
 */
db.run(`CREATE TABLE IF NOT EXISTS account_turn (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES account_keys(user_id) ON DELETE CASCADE,
  kind TEXT NOT NULL, urls TEXT NOT NULL, username TEXT NOT NULL DEFAULT '', sealed TEXT NOT NULL, created_at INTEGER NOT NULL
)`);
db.run("CREATE INDEX IF NOT EXISTS account_turn_user ON account_turn (user_id)");

/** Whether this server itself may carry an account's sealed channels (server/relay.ts). The owner turns it on; no row is off. */
db.run("CREATE TABLE IF NOT EXISTS account_relay (user_id TEXT PRIMARY KEY REFERENCES account_keys(user_id) ON DELETE CASCADE, at INTEGER NOT NULL)");
export const relayOn = (userId: string) => config.relay && !!db.query("SELECT 1 FROM account_relay WHERE user_id = ?").get(userId);

const URL_RE = /^(turn|turns):[A-Za-z0-9.\-[\]:]+(\?transport=(udp|tcp))?$/;
const CTRL = /[\x00-\x1f\x7f]/;
const TTL_S = 3600, MAX_ENTRIES = 3, MAX_SERVERS = 6;
type Row = { id: string; kind: string; urls: string; username: string; sealed: string; created_at: number };
export type TurnEntry = { id: string; kind: "static" | "secret"; urls: string[]; username?: string; createdAt: number };

const rows = (userId: string) => db.query<Row, [string]>("SELECT id, kind, urls, username, sealed, created_at FROM account_turn WHERE user_id = ? ORDER BY created_at").all(userId);

/** What the dashboard shows: the servers and the username, never the password or secret. */
export function listTurn(userId: string): TurnEntry[] {
  return rows(userId).map((r) => ({ id: r.id, kind: r.kind === "secret" ? "secret" : "static", urls: JSON.parse(r.urls), ...(r.kind === "static" ? { username: r.username } : {}), createdAt: r.created_at }));
}

/** The relays for this account's browsers and devices, with working credentials (short-lived for "secret" entries). */
export function iceFor(userId: string, now = Date.now()): { urls: string; username: string; credential: string }[] {
  const out: { urls: string; username: string; credential: string }[] = [];
  for (const r of rows(userId)) {
    let secret: string;
    try { secret = open(r.sealed); } catch { continue; } // unreadable (the server's key changed): skipped
    const urls = JSON.parse(r.urls) as string[];
    if (r.kind === "secret") {
      const username = `${Math.floor(now / 1000) + TTL_S}:${sha256(`turn:${userId}:${r.id}`).slice(0, 16)}`; // no account details in the TURN logs
      const credential = createHmac("sha1", secret).update(username).digest("base64");
      for (const u of urls) out.push({ urls: u, username, credential });
    } else for (const u of urls) out.push({ urls: u, username: r.username, credential: secret });
  }
  return out.slice(0, MAX_SERVERS); // a device takes at most this many (shared/rtcrpc.ts)
}

export async function handleTurn(req: Request, s: Session, path: string, ip = ""): Promise<Response | null> {
  if (path === "/api/account/turn" && req.method === "GET") return json(listTurn(s.userId));
  if (path === "/api/account/relay" && req.method === "GET") return json({ on: relayOn(s.userId), allowed: config.relay });
  if (req.method !== "POST") return null;
  if (!hit(`turn:${s.userId}`, 30, 15 * 60_000)) return err(429, "too many changes; try again later");
  const b = await readJson(req);
  if (path === "/api/account/relay") {
    if (typeof b?.on !== "boolean") return err(400, "invalid request");
    if (b.on && !config.relay) return err(403, "this server does not relay traffic");
    if (b.on === relayOn(s.userId)) return json({ ok: true });
    if (b.on) db.query("INSERT OR REPLACE INTO account_relay (user_id, at) VALUES (?, ?)").run(s.userId, Date.now());
    else db.query("DELETE FROM account_relay WHERE user_id = ?").run(s.userId);
    audit(s.userId, b.on ? "server_relay_on" : "server_relay_off", "", ip);
    return json({ ok: true });
  }
  if (path === "/api/account/turn") {
    const urls = Array.isArray(b?.urls) ? b.urls.map((u: unknown) => (typeof u === "string" ? u.trim() : "")).filter(Boolean) : [];
    if (!urls.length || urls.length > 4 || !urls.every((u: string) => u.length <= 256 && URL_RE.test(u))) return err(400, "give 1 to 4 turn: or turns: URLs, like turn:relay.example.com:3478?transport=udp");
    if (b?.kind === "secret") {
      if (typeof b.secret !== "string" || b.secret.length < 16 || b.secret.length > 256 || CTRL.test(b.secret)) return err(400, "the shared secret must be 16 to 256 characters");
    } else if (b?.kind === "static") {
      if (typeof b.username !== "string" || !b.username || b.username.length > 256 || CTRL.test(b.username)) return err(400, "give the username");
      if (typeof b.credential !== "string" || !b.credential || b.credential.length > 256 || CTRL.test(b.credential)) return err(400, "give the password");
    } else return err(400, "invalid request");
    if (rows(s.userId).length >= MAX_ENTRIES) return err(409, `at most ${MAX_ENTRIES} relays; remove one first`);
    const id = randomBytes(8).toString("hex");
    db.query("INSERT INTO account_turn (id, user_id, kind, urls, username, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, s.userId, b.kind, JSON.stringify(urls), b.kind === "static" ? b.username : "", seal(b.kind === "secret" ? b.secret : b.credential), Date.now());
    audit(s.userId, "turn_relay_added", urls[0].slice(0, 120), ip);
    return json({ ok: true, id });
  }
  if (path === "/api/account/turn/delete") {
    if (typeof b?.id !== "string" || !/^[0-9a-f]{16}$/.test(b.id)) return err(400, "invalid request");
    const n = db.query("DELETE FROM account_turn WHERE id = ? AND user_id = ?").run(b.id, s.userId).changes;
    if (!n) return err(404, "not found");
    audit(s.userId, "turn_relay_removed", "", ip);
    return json({ ok: true });
  }
  return null;
}
