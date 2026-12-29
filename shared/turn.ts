import type { RtcIceServer } from "./rtcrpc.ts";

/**
 * TURN relays the owner set up (Account → Relay), for when a browser and a device, or two devices, cannot reach each other directly. TURN
 * only forwards DTLS packets it cannot read, and Doroko encrypts again inside them. They are settings the devices share (daemon/replica.ts);
 * the Doroko server never hears of them.
 *
 *   static  a fixed username and password (`key`)
 *   secret  the TURN server's shared secret (`key`; coturn `use-auth-secret`, the "TURN REST API"): devices make short-lived credentials
 *           from it, and browsers only ever get such a credential, never the secret
 *   cloudflare  a TURN key of Cloudflare's: its ID (`username`) and API token (`key`). Devices ask Cloudflare for credentials with it, which
 *           last two days at most, and browsers only ever get those. The addresses are Cloudflare's, the same for everyone
 */
export type TurnKind = "static" | "secret" | "cloudflare";
export type TurnRelay = { kind: TurnKind; urls: string[]; username?: string; key: string; at: number };
/** What a browser is shown: never the password or secret. */
export type TurnView = { id: string; kind: TurnKind; urls: string[]; username?: string; at: number };
/** `ice`: working credentials for this browser, which keeps a copy: it needs them before it reaches any device. */
export type TurnSettings = { relays: TurnView[]; ice: RtcIceServer[]; /** Whether the Doroko server itself may carry traffic, once someone chose. */ server?: RelayChoice };
/** Whether the owner lets the Doroko server carry sealed channels, and when they chose: the latest choice counts everywhere. */
export type RelayChoice = { on: boolean; at: number };
export function parseRelayChoice(v: unknown): RelayChoice | null {
  const c = v as Partial<RelayChoice> | null;
  return !!c && typeof c === "object" && typeof c.on === "boolean" && Number.isSafeInteger(c.at) && c.at! > 0 ? { on: c.on, at: c.at! } : null;
}
export const MAX_RELAYS = 3;
/** UDP first; TLS on 443 for networks that let nothing else out. Few, because a connection tries them all and takes at most 6. */
export const CLOUDFLARE_URLS = ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"];

const URL_RE = /^(turn|turns):[A-Za-z0-9.\-[\]:]+(\?transport=(udp|tcp))?$/;
const text = (v: unknown, min: number): v is string => typeof v === "string" && v.length >= min && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);

/** What is wrong with a relay as typed, in words, or null. */
export function relayProblem(v: { kind?: unknown; urls?: unknown; username?: unknown; key?: unknown }): string | null {
  if (v.kind === "cloudflare") {
    if (typeof v.username !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(v.username)) return "Give the TURN key's ID, as Cloudflare shows it";
    return typeof v.key === "string" && /^[A-Za-z0-9_.-]{20,256}$/.test(v.key) ? null : "Give the TURN key's API token, as Cloudflare shows it";
  }
  if (!Array.isArray(v.urls) || !v.urls.length || v.urls.length > 4 || !v.urls.every((u) => typeof u === "string" && u.length <= 256 && URL_RE.test(u)))
    return "Give 1 to 4 turn: or turns: URLs, like turn:relay.example.com:3478?transport=udp";
  if (v.kind === "secret") return text(v.key, 16) ? null : "The shared secret must be 16 to 256 characters";
  if (v.kind !== "static") return "Choose how to sign in to the relay";
  return !text(v.username, 1) ? "Give the username" : !text(v.key, 1) ? "Give the password" : null;
}
/** Only the known fields of a valid relay, or null. */
export function parseRelay(v: unknown): TurnRelay | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  if (relayProblem(r) || !Number.isSafeInteger(r.at) || Number(r.at) <= 0) return null;
  return { kind: r.kind as TurnRelay["kind"], urls: r.kind === "cloudflare" ? [...CLOUDFLARE_URLS] : [...r.urls as string[]], ...(r.kind !== "secret" ? { username: r.username as string } : {}), key: r.key as string, at: r.at as number };
}
