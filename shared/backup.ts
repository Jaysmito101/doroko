import { hkdf } from "@noble/hashes/hkdf.js";
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * A backup file (daemon/backup.ts makes and opens them): one part per device, one after the other, each of its own and all with one password.
 * Every part is encrypted on its device. A browser that asks for one works the key out from the password itself and gives each device only
 * the key of its own part, so no device learns the password or could open another's.
 *
 *   part   = MAGIC, length of the header (4 bytes), header (JSON), frames
 *   frame  = length of what follows (4 bytes; its top bit marks the last frame), AES-256-GCM of up to FRAME bytes
 *
 * The number of a frame and whether it is the last are its nonce, and the header is part of the key: nothing can be left out, moved or cut off.
 */
export const MAGIC = utf8ToBytes("DOROKO-BACKUP-1\n");
export const FRAME = 1024 * 1024, TAG = 16, LAST = 0x80000000;
/** Fixed, so that a file cannot ask for more (or settle for less) work. */
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, dkLen: 32 };
export const MIN_PASSWORD = 12;

const HEX32 = /^[0-9a-f]{32}$/;
export type BackupHeader = { v: 1; /** Of the password's key: one for the whole file. */ salt: string; /** Of this part's key. */ part: string; at: number };
export function parseHeader(text: string): BackupHeader | null {
  try {
    const h = JSON.parse(text) as BackupHeader;
    return h?.v === 1 && HEX32.test(h.salt) && HEX32.test(h.part) && Number.isSafeInteger(h.at) ? h : null;
  } catch { return null; }
}
export const newSalt = () => bytesToHex(crypto.getRandomValues(new Uint8Array(16)));

const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** 100 random bits, readable. */
export const newPassword = () => Array.from(crypto.getRandomValues(new Uint8Array(20)), (x) => ALPHA[x & 31]).join("").match(/.{4}/g)!.join("-");
/** One that was made here may be typed in small letters and with spaces. */
export function cleanPassword(raw: string): string {
  const p = raw.normalize("NFKC").trim(), made = p.toUpperCase().replace(/[\s-]/g, "");
  return made.length === 20 && [...made].every((x) => ALPHA.includes(x)) ? made.match(/.{4}/g)!.join("-") : p;
}
export function checkPassword(raw: string): string {
  const p = cleanPassword(raw);
  if (p.length < MIN_PASSWORD) throw new Error(`The backup password needs at least ${MIN_PASSWORD} characters.`);
  if (p.length > 200) throw new Error("The backup password is too long.");
  return p;
}
/** Takes a second or so, on purpose. */
export const passwordKey = (password: string, salt: string) => scryptAsync(utf8ToBytes(cleanPassword(password)), hexToBytes(salt), SCRYPT);
/** What a device gets to make its part with. */
export const partKey = (key: Uint8Array, part: string) => bytesToHex(hkdf(sha256, key, hexToBytes(part), utf8ToBytes("doroko-backup-part-v1"), 32));
export const frameKey = (part: string, header: Uint8Array) => hkdf(sha256, hexToBytes(part), sha256(header), utf8ToBytes("doroko-backup-frames-v1"), 32);
export function nonceOf(n: number, last: boolean): Uint8Array {
  const b = new Uint8Array(12);
  new DataView(b.buffer).setUint32(7, n);
  b[11] = last ? 1 : 0;
  return b;
}

// ---------------- what the browser asks a device (backup.start, backup.read, backup.end) ----------------
/** The first protocol whose devices can be asked. */
export const BACKUP_FROM = 76;
export const PIECE = 512 * 1024;
/** `size`: as much as is ready. `left`: files that could not be read. */
export type BackupPiece = { data: string; size: number; done: boolean; files: number; left: string[] };
export const backupName = (who: string, at = new Date()) => {
  const two = (n: number) => String(n).padStart(2, "0");
  return `doroko-backup-${who.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "device"}-${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}.doroko`;
};
