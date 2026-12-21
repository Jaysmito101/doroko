import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";

const path = join(config.dataDir, "doroko.db");
export const db = new Database(path, { create: true, strict: true });
try { chmodSync(path, 0o600); } catch {}
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA foreign_keys = ON");
db.run("PRAGMA secure_delete = ON");

db.run(`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pw_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  password_setup_hash TEXT,
  password_setup_expires INTEGER,
  failed INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
)`);
db.run(`CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
)`);
db.run(`CREATE TABLE IF NOT EXISTS enroll_tokens (
  hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
)`);
db.run(`CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '',
  secret_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL DEFAULT 0
)`);
db.run(`CREATE TABLE IF NOT EXISTS device_logs (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL,
  msg TEXT NOT NULL,
  PRIMARY KEY (device_id, seq)
) WITHOUT ROWID`);
// Account keys (shared/account.ts): the public root, the root encrypted with the owner's recovery code (unreadable here), the
// credentials it signed (public keys) and its signed revocation list. Devices and browsers verify all of it themselves.
db.run(`CREATE TABLE IF NOT EXISTS account_keys (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  root_pk TEXT NOT NULL,
  wrapped TEXT NOT NULL,
  revoked TEXT,
  created_at INTEGER NOT NULL
)`);
db.run(`CREATE TABLE IF NOT EXISTS account_creds (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pk TEXT NOT NULL,
  cred TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (user_id, pk)
)`);
db.run(`CREATE TABLE IF NOT EXISTS github_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_sealed TEXT NOT NULL,
  github_id INTEGER NOT NULL,
  login TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, github_id)
)`);
db.run(`CREATE TABLE IF NOT EXISTS github_repositories (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  connection_id INTEGER NOT NULL REFERENCES github_connections(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, workspace_id)
) WITHOUT ROWID`);

// ---- lightweight migrations (idempotent) ----
for (const sql of [
  "ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE users ADD COLUMN password_setup_hash TEXT",
  "ALTER TABLE users ADD COLUMN password_setup_expires INTEGER",
  "ALTER TABLE users ADD COLUMN totp_secret TEXT",
  "ALTER TABLE users ADD COLUMN totp_step INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE users ADD COLUMN totp_pending TEXT",
  "ALTER TABLE devices ADD COLUMN protocol INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE devices ADD COLUMN log_floor INTEGER NOT NULL DEFAULT 0", // entries up to this seq were cleared on purpose: never ask the device to re-send them
  "ALTER TABLE users ADD COLUMN recovery TEXT NOT NULL DEFAULT '[]'", // JSON array of sha256 hashes of unused recovery codes
  "ALTER TABLE sessions ADD COLUMN ip TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE sessions ADD COLUMN ua TEXT NOT NULL DEFAULT ''",
  // salted hash of the machine (and OS account) a device runs on: re-running the install there renews that device instead of adding one
  "ALTER TABLE devices ADD COLUMN hw TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE enroll_tokens ADD COLUMN device_id TEXT",
  // the device's public identity key (Ed25519, hex), as it reports it: other devices use it to authenticate their end-to-end encrypted channel to it
  "ALTER TABLE devices ADD COLUMN idpk TEXT NOT NULL DEFAULT ''",
]) { try { db.run(sql); } catch {} }
db.run("CREATE INDEX IF NOT EXISTS devices_owner_hw ON devices (owner_id, hw)");

// Chat summaries now live only in the browser's encrypted local cache.
db.run("DROP TABLE IF EXISTS chat_cache");
db.run("DROP TABLE IF EXISTS user_prefs");
