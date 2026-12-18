import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";

/**
 * This device's long-term identity: an Ed25519 key made once, here, and never sent anywhere (only the public half is shared).
 * Other devices use it to know a message really came from this device, and this device uses theirs the same way: the server relays
 * encrypted traffic between them but cannot sign as any of them. See daemon/peer.ts.
 */
export type Identity = { publicHex: string; sign(message: Uint8Array): string };

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));

export function loadIdentity(dir: string): Identity {
  const file = join(dir, "identity.json");
  let secret = "";
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (typeof j?.secret === "string" && /^[0-9a-f]{64}$/.test(j.secret)) secret = j.secret;
  } catch { /* none yet */ }
  if (!secret) {
    secret = hex(ed25519.utils.randomSecretKey());
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = file + ".tmp";
    writeFileSync(tmp, JSON.stringify({ v: 1, secret }), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, file);
  }
  const sk = unhex(secret);
  return { publicHex: hex(ed25519.getPublicKey(sk)), sign: (m) => hex(ed25519.sign(m, sk)) };
}

export const hasIdentity = (dir: string) => existsSync(join(dir, "identity.json"));

export function verifySignature(publicHex: string, message: Uint8Array, sigHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(publicHex) || !/^[0-9a-f]{128}$/.test(sigHex)) return false;
  try { return ed25519.verify(unhex(sigHex), message, unhex(publicHex)); } catch { return false; }
}

export { fingerprint } from "../shared/fingerprint.ts";
