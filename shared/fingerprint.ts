import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

/** A short form of a public key for people to compare, e.g. "A1B2 C3D4 E5F6 0718 293A 4B5C 6D7E 8F90 A1B2 C3D4" (first 20 bytes of its SHA-256). */
export function fingerprint(publicHex: string): string {
  const h = bytesToHex(sha256(hexToBytes(publicHex))).slice(0, 40).toUpperCase();
  return h.match(/.{4}/g)!.join(" ");
}
