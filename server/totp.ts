import { createHmac, randomBytes } from "node:crypto";
import { safeEqual } from "./crypto.ts";

const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function newSecret(): string {
  const b = randomBytes(20); let bits = 0, v = 0, out = "";
  for (const x of b) { v = (v << 8) | x; bits += 8; while (bits >= 5) { out += A[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  return out;
}
function decode(s: string): Buffer {
  let bits = 0, v = 0; const out: number[] = [];
  for (const ch of s) { v = (v << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function code(secret: string, step: number): string {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", decode(secret)).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const n = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 1_000_000).padStart(6, "0");
}
/** Returns the matched time step (for replay protection) or null. Window: +-1 step (30s). */
export function verify(secret: string, input: string, lastStep: number): number | null {
  if (!/^\d{6}$/.test(input)) return null;
  const now = Math.floor(Date.now() / 30_000);
  for (const s of [now - 1, now, now + 1]) if (s > lastStep && safeEqual(code(secret, s), input)) return s;
  return null;
}
export const otpauth = (user: string, secret: string) =>
  `otpauth://totp/Doroko:${encodeURIComponent(user)}?secret=${secret}&issuer=Doroko&algorithm=SHA1&digits=6&period=30`;
