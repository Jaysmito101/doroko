import type { PqAnswer, PqOffer } from "../shared/pqc.ts";
import { handshakeText, type DeviceAuth, type HandshakeKind } from "../shared/dashauth.ts";
import { loadConfig } from "./config.ts";
import { identity } from "./peerruntime.ts";
import { state } from "./account.ts";

/** This device's signature over a handshake with a dashboard tab (see shared/dashauth.ts). Absent when the device has no identity yet. */
export function authFor(kind: HandshakeKind, scope: string, offer: PqOffer, answer: PqAnswer): DeviceAuth | undefined {
  try {
    const id = identity();
    const acct = state(); // the device's credential under its account's root, so the tab can check it belongs to its own account
    const text = new TextEncoder().encode(handshakeText(kind, loadConfig().deviceId, scope, offer, answer));
    return { idpk: id.publicHex, sig: id.sign(text), ...(acct?.cred.pq ? { pq: id.pq.sign(text) } : {}), ...(acct ? { cred: acct.cred } : {}) };
  } catch { return undefined; } // not enrolled (tests, a half-set-up device): the exchange still works, unsigned
}
