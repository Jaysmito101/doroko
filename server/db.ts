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

// The only thing kept about an account: what brings it back when every browser is lost. The public root names it; the root, the post-quantum
// root's seed and the inbox secret are encrypted with the owner's recovery code, which never comes here; `locator` is that code's hash.
// Which browsers and devices belong to it, and which no longer do, is kept by those devices (server/auth.ts only remembers while it runs).
db.run(`CREATE TABLE IF NOT EXISTS account_keys (
  user_id TEXT PRIMARY KEY NOT NULL,
  root_pk TEXT NOT NULL UNIQUE,
  wrapped TEXT NOT NULL,
  inbox TEXT,
  pq TEXT,
  locator TEXT,
  created_at INTEGER NOT NULL
)`);
// databases from before some of these columns
for (const column of ["locator", "pq", "inbox"]) { try { db.run(`ALTER TABLE account_keys ADD COLUMN ${column} TEXT`); } catch { /* already there */ } }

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
