import type { AccountCred, Revocations } from "../shared/account.ts";
import { safeEqual, sha256 } from "./crypto.ts";
import { db } from "./db.ts";

/**
 * What a server from before 0.5.16 stored about accounts: their recovery copy, and before 0.5.15 their browsers and devices too. Nothing is
 * added to it any more and a new server has none of it. It is read so that nobody has to pair again: a browser takes it along to the owner's
 * devices (web/accountkey.ts), a device from before can still sign in with its secret and update, and what was removed back then stays
 * removed. The owner deletes it when their devices have it (`forgetLegacyAccount`).
 */
const has = (table: string) => !!db?.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
const keys = () => has("account_keys"), devices = () => has("devices"), creds = () => has("account_creds"), relay = () => has("account_relay");
const revoked = () => keys() && !!db!.query("SELECT 1 FROM pragma_table_info('account_keys') WHERE name = 'revoked'").get();

type Key = { root_pk: string; wrapped: string; inbox: string | null; pq: string | null };
const parts = (k: Key) => ({ wrapped: JSON.parse(k.wrapped), inbox: JSON.parse(k.inbox ?? "null"), pq: JSON.parse(k.pq ?? "null") });
/** The account's old recovery copy, as it was stored. */
export function legacyKey(owner: string) {
  const k = keys() ? db!.query<Key, [string]>("SELECT root_pk, wrapped, inbox, pq FROM account_keys WHERE user_id = ?").get(owner) : null;
  return k && parts(k);
}
/** The same, for a browser that has only the recovery code: `locator` is its hash. */
export function legacyByLocator(locator: string) {
  const k = keys() ? db!.query<Key, [string]>("SELECT root_pk, wrapped, inbox, pq FROM account_keys WHERE locator = ?").get(locator) : null;
  return k && { rootPk: k.root_pk, ...parts(k) };
}
export const legacyRoot = (owner: string) => keys() ? db!.query<{ root_pk: string }, [string]>("SELECT root_pk FROM account_keys WHERE user_id = ?").get(owner)?.root_pk ?? null : null;

export type LegacyDevice = { id: string; owner_id: string; name: string; os: string; arch: string; version: string; protocol: number; idpk: string; secret_hash: string };
const device = (id: string) => devices() ? db!.query<LegacyDevice, [string]>("SELECT id, owner_id, name, os, arch, version, protocol, idpk, secret_hash FROM devices WHERE id = ?").get(id) : null;

const DUMMY_HASH = sha256("x".repeat(43));
/** The device an old `Bearer id.secret` belongs to. */
export function legacyDevice(req: Request): LegacyDevice | null {
  const m = /^Bearer ([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const row = device(m[1]!), ok = safeEqual(sha256(m[2]!), row?.secret_hash ?? DUMMY_HASH);
  return row && ok ? row : null;
}
/** The owner removed it, or it uninstalled itself: its old secret stops working. */
export const forgetLegacyDevice = (owner: string, id: string) => devices() && db!.query("DELETE FROM devices WHERE id = ? AND owner_id = ?").run(id, owner).changes > 0;

const credsOf = (owner: string) => creds() ? db!.query<{ cred: string }, [string]>("SELECT cred FROM account_creds WHERE user_id = ? ORDER BY at").all(owner).map((x) => JSON.parse(x.cred) as AccountCred) : [];
export function legacyBrowser(owner: string, pk: string): AccountCred | null {
  const row = creds() ? db!.query<{ cred: string }, [string, string]>("SELECT cred FROM account_creds WHERE user_id = ? AND pk = ?").get(owner, pk) : null;
  return row ? JSON.parse(row.cred) as AccountCred : null;
}
/** Removing a device used to delete its row and leave its credential valid: one with a credential and no row was removed. */
export function legacyRemoved(owner: string, cred: AccountCred): boolean {
  if (!devices() || cred.kind !== "device" || legacyBrowser(owner, cred.pk)?.sig !== cred.sig) return false;
  return device(cred.dev!)?.owner_id !== owner;
}
/** The old lists, for a browser to take along. */
export function legacyAccount(owner: string) {
  const all = credsOf(owner), removed = all.filter((c) => legacyRemoved(owner, c)).map((c) => c.pk);
  return { creds: all.filter((c) => !removed.includes(c.pk)), removed };
}
export function legacyRevocations(root: string): Revocations | null {
  const row = revoked() ? db!.query<{ revoked: string | null }, [string]>("SELECT revoked FROM account_keys WHERE root_pk = ?").get(root) : null;
  return row?.revoked ? JSON.parse(row.revoked) as Revocations : null;
}
export const legacyRelayAt = (owner: string) => relay() ? db!.query<{ at: number }, [string]>("SELECT at FROM account_relay WHERE user_id = ?").get(owner)?.at ?? 0 : 0;
export const forgetLegacyRelay = (owner: string) => { if (relay()) db!.query("DELETE FROM account_relay WHERE user_id = ?").run(owner); };

/**
 * Everything stored about an account, in whichever tables earlier versions had, on its owner's word. Tasks that were never moved to a device
 * are the owner's own work and exist nowhere else: they stay.
 */
export function forgetLegacyAccount(owner: string): boolean {
  if (!db) return false;
  let n = 0;
  db.run("PRAGMA foreign_keys = OFF"); // each table is gone through here: nothing is to disappear along with an account's row
  try { db.transaction(() => {
    for (const { name } of db!.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'calendar_%'").all())
      for (const { name: column } of db!.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?) WHERE name IN ('user_id', 'owner_id')").all(name))
        n += db!.query(`DELETE FROM "${name}" WHERE ${column} = ?`).run(owner).changes;
  })(); } finally { db.run("PRAGMA foreign_keys = ON"); }
  try { db.run("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* at the next one */ }
  return n > 0;
}
