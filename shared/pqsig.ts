import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

/**
 * Post-quantum signatures (FIPS 204 ML-DSA-65), always used beside an Ed25519 signature over the same statement and never instead of it:
 * forging needs both broken. Keys and signatures travel as base64; a private key is kept as its 32-byte seed (hex).
 */
const CONTEXT = new TextEncoder().encode("doroko-pq-v1");
const { publicKey: PK_BYTES, signature: SIG_BYTES } = ml_dsa65.lengths as { publicKey: number; signature: number };
const B64 = /^[A-Za-z0-9+/]+={0,2}$/, SEED = /^[0-9a-f]{64}$/;

const b64 = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const unhex = (s: string) => Uint8Array.from(s.match(/.{2}/g) ?? [], (h) => parseInt(h, 16));
const bytes = (m: string | Uint8Array) => (typeof m === "string" ? new TextEncoder().encode(m) : m);
const isB64 = (v: unknown, n: number): v is string => typeof v === "string" && v.length === Math.ceil(n / 3) * 4 && B64.test(v);

export const isPqPublic = (v: unknown): v is string => isB64(v, PK_BYTES);
export const isPqSignature = (v: unknown): v is string => isB64(v, SIG_BYTES);
export const isPqSeed = (v: unknown): v is string => typeof v === "string" && SEED.test(v);

export const newPqSeed = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");

export type PqSigner = { pk: string; sign(message: string | Uint8Array): string };
export function pqSigner(seed: string): PqSigner {
  if (!isPqSeed(seed)) throw new Error("invalid post-quantum key");
  const k = ml_dsa65.keygen(unhex(seed));
  return { pk: b64(k.publicKey), sign: (m) => b64(ml_dsa65.sign(bytes(m), k.secretKey, { context: CONTEXT })) };
}
export function verifyPq(pk: unknown, message: string | Uint8Array, sig: unknown): boolean {
  if (!isPqPublic(pk) || !isPqSignature(sig)) return false;
  try { return ml_dsa65.verify(unb64(sig), bytes(message), unb64(pk), { context: CONTEXT }); } catch { return false; }
}
