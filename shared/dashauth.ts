import type { PqAnswer, PqOffer } from "./pqc.ts";
import { isPqSignature } from "./pqsig.ts";

/**
 * A device proves to the dashboard tab that it is the device it claims to be, so the server (which relays the key exchange) cannot sit in the
 * middle of an "encrypted" session. The device signs its half of the handshake with its long-term Ed25519 identity key (daemon/identity.ts);
 * the tab checks the signature against the key it remembers for that device (web/devicekeys.ts), and on first contact asks the person to
 * compare the key's fingerprint with `doroko fingerprint` on the device.
 *
 * The signed text binds the exchange's kind, the device's id, the session and both halves of the handshake: a signature made for one session
 * or device is worthless for any other.
 *
 * `pq` is an ML-DSA-65 signature over the same text, by the post-quantum key the device's credential names. The tab requires it once the
 * account has a post-quantum root (web/accountkey.ts checkDeviceAccount).
 */
export type DeviceAuth = { idpk: string; sig: string; pq?: string; cred?: import("./account.ts").AccountCred };
export type HandshakeKind = "terminal" | "rpc";

export const isDeviceAuth = (v: unknown): v is DeviceAuth =>
  !!v && typeof v === "object" && typeof (v as DeviceAuth).idpk === "string" && /^[0-9a-f]{64}$/.test((v as DeviceAuth).idpk)
  && typeof (v as DeviceAuth).sig === "string" && /^[0-9a-f]{128}$/.test((v as DeviceAuth).sig)
  && ((v as DeviceAuth).pq === undefined || isPqSignature((v as DeviceAuth).pq));

export function handshakeText(kind: HandshakeKind, deviceId: string, scope: string, offer: PqOffer, answer: PqAnswer): string {
  return `doroko-dash-v1|${kind}|${deviceId}|${scope}|${offer.mlkemPk}|${offer.x25519Pk}|${offer.nonce}|${answer.sid}|${answer.mlkemCt}|${answer.x25519Pk}|${answer.nonce}`;
}
