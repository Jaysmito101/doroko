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

// ---- lightweight migrations (idempotent) ----
for (const sql of [
  "ALTER TABLE users ADD COLUMN totp_secret TEXT",
  "ALTER TABLE users ADD COLUMN totp_step INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE users ADD COLUMN totp_pending TEXT",
  "ALTER TABLE devices ADD COLUMN protocol INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE devices ADD COLUMN log_floor INTEGER NOT NULL DEFAULT 0", // entries up to this seq were cleared on purpose: never ask the device to re-send them
  "ALTER TABLE users ADD COLUMN recovery TEXT NOT NULL DEFAULT '[]'", // JSON array of sha256 hashes of unused recovery codes
  "ALTER TABLE sessions ADD COLUMN ip TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE sessions ADD COLUMN ua TEXT NOT NULL DEFAULT ''",
]) { try { db.run(sql); } catch {} }
