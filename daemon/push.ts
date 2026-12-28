import { createCipheriv, createECDH, createHash, createHmac, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import type { PushTarget } from "../shared/alerts.ts";

/**
 * Alerts for a browser that is closed (Web Push). This device encrypts them for that one browser (RFC 8291), so the browser maker's push
 * service, which carries them, learns that something was sent and when, never what. Nothing goes through the Doroko server.
 */
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url"), un = (s: string) => Buffer.from(s, "base64url");
const hkdf = (salt: Uint8Array, key: Uint8Array, info: Uint8Array, n: number) => Buffer.from(hkdfSync("sha256", key, salt, info, n));

/** RFC 8291 in one record (aes128gcm, RFC 8188). `fixed`: the sender's key and salt, for the RFC's test vector only. */
export function encrypt(text: Uint8Array, to: Pick<PushTarget, "p256dh" | "auth">, fixed?: { key: Buffer; salt: Buffer }): Buffer {
  const us = createECDH("prime256v1"), them = un(to.p256dh);
  if (fixed) us.setPrivateKey(fixed.key); else us.generateKeys();
  const mine = us.getPublicKey(), salt = fixed?.salt ?? randomBytes(16);
  const ikm = hkdf(un(to.auth), us.computeSecret(them), Buffer.concat([Buffer.from("WebPush: info\0"), them, mine]), 32);
  const c = createCipheriv("aes-128-gcm", hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16), hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12));
  const body = Buffer.concat([c.update(text), c.update(Buffer.from([2])), c.final(), c.getAuthTag()]);
  const size = Buffer.alloc(4); size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([mine.length]), mine, body]);
}

/** Proof to the push service that this is the sender the browser subscribed to (RFC 8292), with the browser's own key pair. */
export function vapid(to: Pick<PushTarget, "endpoint" | "pub" | "key">, contact: string, now = Date.now()): string {
  const pub = un(to.pub), part = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  const head = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(to.endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact })}`;
  const key = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)), d: to.key } });
  return `vapid t=${head}.${b64u(sign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }))}, k=${to.pub}`;
}

export type PushMessage = { title: string; body: string; tag: string; hash: string; ask?: true };
/** "gone": the browser no longer has this subscription. */
export async function push(to: PushTarget, m: PushMessage, contact: string, send: typeof fetch = fetch): Promise<"sent" | "gone" | "failed"> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await send(to.endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), body: new Uint8Array(encrypt(Buffer.from(JSON.stringify(m)), to)),
        headers: { Authorization: vapid(to, contact), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: m.ask ? "high" : "normal",
          // a newer alert about the same chat replaces one not delivered yet; the name says nothing to the push service
          Topic: createHmac("sha256", un(to.auth)).update(m.tag).digest("base64url").slice(0, 32) },
      });
      await r.body?.cancel();
      if (r.ok) return "sent";
      if (r.status === 404 || r.status === 410) return "gone";
      if (r.status !== 429 && r.status < 500) return "failed";
    } catch { /* offline for a moment */ }
    if (i < 2) await new Promise((f) => setTimeout(f, 2000 * (i + 1)));
  }
  return "failed";
}
export const pushId = (endpoint: string) => createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
