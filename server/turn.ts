import { createHmac } from "node:crypto";
import { sha256 } from "./crypto.ts";

/**
 * Short-lived credentials for a standard TURN server (coturn's `use-auth-secret`, the "TURN REST API" scheme), so a dashboard tab and a
 * device that cannot reach each other directly can still connect over WebRTC. TURN is a generic relay: it forwards DTLS packets it cannot
 * read, and Doroko encrypts again inside them. The server here only issues credentials; it never carries the traffic itself.
 *
 *   DOROKO_TURN_URLS    comma-separated, e.g. turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp
 *   DOROKO_TURN_SECRET  the shared secret configured on the TURN server
 *   DOROKO_TURN_TTL     seconds a credential lasts (default 3600)
 */
const URLS = (process.env.DOROKO_TURN_URLS ?? "").split(",").map((u) => u.trim())
  .filter((u) => /^(turn|turns):[A-Za-z0-9.\-[\]:]+(\?transport=(udp|tcp))?$/.test(u)).slice(0, 4);
const SECRET = process.env.DOROKO_TURN_SECRET ?? "";
const TTL = Math.min(86_400, Math.max(300, Math.floor(Number(process.env.DOROKO_TURN_TTL) || 3600)));

export const turnConfigured = () => URLS.length > 0 && SECRET.length >= 16;

/** The TURN servers for this user, with a credential valid for TTL seconds (empty when TURN is not configured). */
export function iceFor(userId: number, now = Date.now()): { urls: string; username: string; credential: string }[] {
  if (!turnConfigured()) return [];
  const username = `${Math.floor(now / 1000) + TTL}:${sha256(`turn:${userId}`).slice(0, 16)}`; // no account details in the TURN logs
  const credential = createHmac("sha1", SECRET).update(username).digest("base64");
  return URLS.map((urls) => ({ urls, username, credential }));
}
