import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";

const path = join(config.dataDir, "doroko-keys.db");
/**
 * What a server from before 0.5.16 stored, or null: a new one stores nothing. Accounts live in their owners' browsers and devices; this
 * server goes by what the account's key signed and only remembers while it runs. Nothing is added here any more (server/legacy.ts reads it).
 */
export let db: Database | null = null;
export function openStored() {
  if (db || !existsSync(path)) return;
  db = new Database(path, { strict: true });
  tidy(db);
}
openStored();
function tidy(db: Database) {
  try { chmodSync(path, 0o600); } catch {}
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA secure_delete = ON");

  // databases from before some of these columns
  for (const c of ["protocol INTEGER NOT NULL DEFAULT 1", "idpk TEXT NOT NULL DEFAULT ''"]) { try { db.run(`ALTER TABLE devices ADD COLUMN ${c}`); } catch { /* already there, or no such table */ } }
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
}
