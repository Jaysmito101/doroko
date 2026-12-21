import { x25519 } from "@noble/curves/ed25519.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

/**
 * One-way sealed messages to an account (the inbox): anyone with the account's inbox PUBLIC key can seal; only the account's trusted
 * browsers, which hold the private key, can open. Hybrid like the channels (shared/pqc.ts): ML-KEM-768 + an ephemeral X25519, both secrets
 * through HKDF-SHA-256 into AES-256-GCM, bound to the recipient key and the purpose. Works the same in browsers and Bun.
 */
export type InboxPublic = { mlkem: string; x25519: string };
export type InboxSecret = { mlkem: string; x25519: string };

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
export const SEALED_PREFIX = "s1.";
const INFO = "doroko-inbox-v1";

export function generateInboxKey(): { pub: InboxPublic; secret: InboxSecret } {
  const k = ml_kem768.keygen(), xs = x25519.utils.randomSecretKey();
  return { pub: { mlkem: b64(k.publicKey), x25519: b64(x25519.getPublicKey(xs)) }, secret: { mlkem: b64(k.secretKey), x25519: b64(xs) } };
}
export const isInboxPublic = (v: unknown): v is InboxPublic => !!v && typeof v === "object"
  && typeof (v as InboxPublic).mlkem === "string" && (v as InboxPublic).mlkem.length === 1580 && typeof (v as InboxPublic).x25519 === "string" && (v as InboxPublic).x25519.length === 44;

async function aesKey(ssKem: Uint8Array, ssX: Uint8Array, pub: InboxPublic, kemCt: Uint8Array, epk: Uint8Array) {
  const ikm = await crypto.subtle.importKey("raw", cat(ssKem, ssX), "HKDF", false, ["deriveKey"]);
  const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", cat(unb64(pub.mlkem), unb64(pub.x25519), kemCt, epk)));
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(INFO) }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Seal text to the inbox key: "s1." + base64 JSON. */
export async function seal(pub: InboxPublic, text: string): Promise<string> {
  const { cipherText: kemCt, sharedSecret: ssKem } = ml_kem768.encapsulate(unb64(pub.mlkem));
  const es = x25519.utils.randomSecretKey(), epk = x25519.getPublicKey(es);
  const key = await aesKey(ssKem, x25519.getSharedSecret(es, unb64(pub.x25519)), pub, kemCt, epk);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(INFO) }, key, enc.encode(text)));
  return SEALED_PREFIX + btoa(JSON.stringify({ k: b64(kemCt), e: b64(epk), i: b64(iv), c: b64(ct) }));
}

/** Open a sealed text with the inbox secret key (throws when it was not sealed to it, or was altered). */
export async function open(pub: InboxPublic, secret: InboxSecret, sealed: string): Promise<string> {
  if (!sealed.startsWith(SEALED_PREFIX)) throw new Error("not sealed");
  const m = JSON.parse(atob(sealed.slice(SEALED_PREFIX.length))) as { k: string; e: string; i: string; c: string };
  const kemCt = unb64(m.k), epk = unb64(m.e);
  const ssKem = ml_kem768.decapsulate(kemCt, unb64(secret.mlkem));
  const key = await aesKey(ssKem, x25519.getSharedSecret(unb64(secret.x25519), epk), pub, kemCt, epk);
  return dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(m.i), additionalData: enc.encode(INFO) }, key, unb64(m.c)));
}
