import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { isPqSeed, newPqSeed, pqSigner, type PqSigner } from "../shared/pqsig.ts";

/**
 * This device's long-term identity: an Ed25519 key made once, here, and never sent anywhere (only the public half is shared).
 * Other devices use it to know a message really came from this device, and this device uses theirs the same way: the server relays
 * encrypted traffic between them but cannot sign as any of them. See daemon/peer.ts.
 * `pq` is its post-quantum half (ML-DSA-65): made the same way, and vouched for by the credential the account's root signed.
 */
export type Identity = {
  publicHex: string; sign(message: Uint8Array): string; pq: PqSigner;
  /**
   * 32 bytes, in hex, that only this device and the one with that key can work out (X25519 between the two keys), or only this device. For
   * labels on relays (daemon/catchup.ts), never to protect content: that is what the channel's own, post-quantum key exchange is for.
   */
  between(peerHex: string, use: string): string; own(use: string): string;
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));

/** Give up this device's key: it was removed from its account for good, and the device is being added again. */
export const dropIdentity = (dir: string) => rmSync(join(dir, "identity.json"), { force: true });

export function loadIdentity(dir: string): Identity {
  const file = join(dir, "identity.json");
  let secret = "", pqSeed = "";
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (typeof j?.secret === "string" && /^[0-9a-f]{64}$/.test(j.secret)) secret = j.secret;
    if (secret && isPqSeed(j.pqSeed)) pqSeed = j.pqSeed;
  } catch { /* none yet */ }
  if (!secret || !pqSeed) { // a device from before post-quantum signatures keeps its key and gets the second one beside it
    secret ||= hex(ed25519.utils.randomSecretKey());
    pqSeed = newPqSeed();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = file + ".tmp";
    writeFileSync(tmp, JSON.stringify({ v: 1, secret, pqSeed }), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, file);
  }
  const sk = unhex(secret);
  const publicHex = hex(ed25519.getPublicKey(sk)), text = (s: string) => new TextEncoder().encode(s);
  return {
    publicHex, sign: (m) => hex(ed25519.sign(m, sk)), pq: pqSigner(pqSeed),
    between: (peer, use) => hex(hkdf(sha256, x25519.getSharedSecret(ed25519.utils.toMontgomerySecret(sk), ed25519.utils.toMontgomery(unhex(peer))), undefined, text(`doroko-between-v1|${use}|${[publicHex, peer].sort().join("|")}`), 32)),
    own: (use) => hex(hkdf(sha256, sk, undefined, text(`doroko-own-v1|${use}`), 32)),
  };
}

export const hasIdentity = (dir: string) => existsSync(join(dir, "identity.json"));

export function verifySignature(publicHex: string, message: Uint8Array, sigHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(publicHex) || !/^[0-9a-f]{128}$/.test(sigHex)) return false;
  // strict: the lenient rules also take a few worthless keys (all zeros, say) for which one signature fits every message
  try { return ed25519.verify(unhex(sigHex), message, unhex(publicHex), { zip215: false }); } catch { return false; }
}

export { fingerprint } from "../shared/fingerprint.ts";
