import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import { config } from "./config.ts";

// At-rest encryption key for secrets stored in the DB (e.g. TOTP seeds). Lives beside the DB, mode 0600.
// Separating key and DB (e.g. DB backups without the key file) limits the blast radius of a DB leak.
const keyPath = join(config.dataDir, "secret.key");
if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32).toString("base64"), { mode: 0o600 });
try { chmodSync(keyPath, 0o600); } catch {}
const key = Buffer.from(readFileSync(keyPath, "utf8").trim(), "base64");
if (key.length !== 32) throw new Error("secret.key is corrupt");

export function seal(plain: string): string {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}
export function open(sealed: string): string {
  const b = Buffer.from(sealed, "base64url");
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}
