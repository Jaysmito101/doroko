import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";

const path = join(config.dataDir, "doroko-keys.db");
export const db = new Database(path, { create: true, strict: true });
try { chmodSync(path, 0o600); } catch {}
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA foreign_keys = ON");
db.run("PRAGMA secure_delete = ON");

db.run(`CREATE TABLE IF NOT EXISTS enroll_tokens (
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES account_keys(user_id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
)`);
db.run(`CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES account_keys(user_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '',
  secret_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL DEFAULT 0
)`);
// Account keys (shared/account.ts): the public root, the root encrypted with the owner's recovery code (unreadable here), the
// credentials it signed (public keys) and its signed revocation list. Devices and browsers verify all of it themselves.
db.run(`CREATE TABLE IF NOT EXISTS account_keys (
  user_id TEXT PRIMARY KEY NOT NULL,
  root_pk TEXT NOT NULL UNIQUE,
  wrapped TEXT NOT NULL,
  revoked TEXT,
  created_at INTEGER NOT NULL
)`);
db.run(`CREATE TABLE IF NOT EXISTS account_creds (
  user_id TEXT NOT NULL REFERENCES account_keys(user_id) ON DELETE CASCADE,
  pk TEXT NOT NULL,
  cred TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (user_id, pk)
)`);

// ---- lightweight migrations (idempotent) ----
for (const sql of [
  "ALTER TABLE devices ADD COLUMN protocol INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE account_keys ADD COLUMN locator TEXT",
  // the account's post-quantum root (shared/account.ts PqRoot): its public record, and its seed encrypted with the recovery code
  "ALTER TABLE account_keys ADD COLUMN pq TEXT",
  // salted hash of the machine (and OS account) a device runs on: re-running the install there renews that device instead of adding one
  "ALTER TABLE devices ADD COLUMN hw TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE enroll_tokens ADD COLUMN device_id TEXT",
  // the device's public identity key (Ed25519, hex), as it reports it: other devices use it to authenticate their end-to-end encrypted channel to it
  "ALTER TABLE devices ADD COLUMN idpk TEXT NOT NULL DEFAULT ''",
  // the owner's signed approval of an update, waiting for the device to connect (shared/updateapproval.ts)
  "ALTER TABLE devices ADD COLUMN update_approval TEXT NOT NULL DEFAULT ''",
]) { try { db.run(sql); } catch {} }
db.run("CREATE INDEX IF NOT EXISTS devices_owner_hw ON devices (owner_id, hw)");

// Chat summaries now live only in the browser's encrypted local cache.
db.run("DROP TABLE IF EXISTS chat_cache");
db.run("DROP TABLE IF EXISTS user_prefs");
// Device logs stay on the devices.
db.run("DROP TABLE IF EXISTS device_logs");
// Tasks live on the devices. What was never moved there is a person's own work, so a table that still holds some is left as it is.
if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'calendar_events'").get()) {
  const left = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM calendar_events").get()!.n;
  if (left) console.warn(`${left} task(s) from an earlier version were never moved to a device: they are still in the calendar_events table of ${path}, and nothing uses them`);
  else { db.run("DROP TABLE IF EXISTS calendar_jobs"); db.run("DROP TABLE calendar_events"); }
}
