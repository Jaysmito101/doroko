import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { normalizePairCode } from "./account.ts";
import { validDeviceCode } from "./recovery.ts";

/**
 * Adding a device without a Doroko server (`doroko setup`, daemon/setup.ts, web/setupdevice.ts). The device is told its account on the device
 * itself, prints a one-time code of 100 random bits, and waits a few minutes on public relays. From the stretched code come the secret both
 * meet under (shared/meeting.ts) and the pairing code each proves to the other, so authorizing it is checked as strictly as with a server.
 */
export const SETUP_LABEL = "setup", SETUP_HELLO = "setup.hello", SETUP_MINUTES = 10;
/** What the browser says first: where its app is, and where its releases are, for a device that has no server to ask. */
export type SetupHello = { app?: string; releases?: string };
/** And what the device answers. */
export type SetupDevice = { id: string; name: string };

export const validSetupCode = (code: string) => normalizePairCode(code).length === 20 && validDeviceCode(code);
export async function setupKeys(code: string): Promise<{ meet: string; pairing: string }> {
  if (!validSetupCode(code)) throw new Error("Enter the code the device printed: 5 groups of 4 letters and digits.");
  const bits = await pbkdf2Async(sha256, utf8ToBytes(normalizePairCode(code)), utf8ToBytes("doroko-setup-v1"), { c: 100_000, dkLen: 40 });
  return { meet: bytesToHex(bits.subarray(0, 32)), pairing: String(new DataView(bits.buffer, bits.byteOffset + 32, 8).getBigUint64(0) % 1_000_000n).padStart(6, "0") };
}

/** The address of a web page or site in one form, or undefined. Unencrypted only on this very machine. */
export function siteUrl(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > 300) return;
  try {
    const u = new URL(v), local = u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    return (u.protocol === "https:" || local) && !u.username && !u.password && !u.search && !u.hash ? u.href.replace(/\/+$/, "") : undefined;
  } catch { return; }
}
export const isSetupDevice = (v: unknown): v is SetupDevice => {
  const d = v as Partial<SetupDevice> | null;
  return !!d && typeof d === "object" && typeof d.id === "string" && /^[\w-]{8,64}$/.test(d.id) && typeof d.name === "string" && d.name.length > 0 && d.name.length <= 64;
};
