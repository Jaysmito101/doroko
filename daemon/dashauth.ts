import type { PqAnswer, PqOffer } from "../shared/pqc.ts";
import { handshakeText, type DeviceAuth, type HandshakeKind } from "../shared/dashauth.ts";
import { loadConfig } from "./config.ts";
import { identity } from "./peerruntime.ts";

/** This device's signature over a handshake with a dashboard tab (see shared/dashauth.ts). Absent when the device has no identity yet. */
export function authFor(kind: HandshakeKind, scope: string, offer: PqOffer, answer: PqAnswer): DeviceAuth | undefined {
  try {
    const id = identity();
    return { idpk: id.publicHex, sig: id.sign(new TextEncoder().encode(handshakeText(kind, loadConfig().deviceId, scope, offer, answer))) };
  } catch { return undefined; } // not enrolled (tests, a half-set-up device): the exchange still works, unsigned
}
