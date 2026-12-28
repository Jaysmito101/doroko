import type { AccountCred, Revocations } from "../shared/account.ts";
import { safeEqual, sha256 } from "./crypto.ts";
import { db } from "./db.ts";

/**
 * What a server from before 0.5.15 stored about browsers and devices. Nothing is added to these tables any more and a new server does not
 * have them. They are read so that nobody has to pair again: a device from before can still sign in with its secret and update, a browser
 * takes the old lists along to the owner's devices (web/accountkey.ts), and what was removed back then stays removed.
 */
const has = (table: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
const devices = () => has("devices"), creds = () => has("account_creds"), relay = () => has("account_relay");
const revoked = () => !!db.query("SELECT 1 FROM pragma_table_info('account_keys') WHERE name = 'revoked'").get();
if (devices()) for (const c of ["protocol INTEGER NOT NULL DEFAULT 1", "idpk TEXT NOT NULL DEFAULT ''"]) { try { db.run(`ALTER TABLE devices ADD COLUMN ${c}`); } catch { /* already there */ } }

export type LegacyDevice = { id: string; owner_id: string; name: string; os: string; arch: string; version: string; protocol: number; idpk: string; secret_hash: string };
const device = (id: string) => devices() ? db.query<LegacyDevice, [string]>("SELECT id, owner_id, name, os, arch, version, protocol, idpk, secret_hash FROM devices WHERE id = ?").get(id) : null;

const DUMMY_HASH = sha256("x".repeat(43));
/** The device an old `Bearer id.secret` belongs to. */
export function legacyDevice(req: Request): LegacyDevice | null {
  const m = /^Bearer ([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const row = device(m[1]!), ok = safeEqual(sha256(m[2]!), row?.secret_hash ?? DUMMY_HASH);
  return row && ok ? row : null;
}
/** The owner removed it, or it uninstalled itself: its old secret stops working. */
export const forgetLegacyDevice = (owner: string, id: string) => devices() && db.query("DELETE FROM devices WHERE id = ? AND owner_id = ?").run(id, owner).changes > 0;

const credsOf = (owner: string) => creds() ? db.query<{ cred: string }, [string]>("SELECT cred FROM account_creds WHERE user_id = ? ORDER BY at").all(owner).map((x) => JSON.parse(x.cred) as AccountCred) : [];
export function legacyBrowser(owner: string, pk: string): AccountCred | null {
  const row = creds() ? db.query<{ cred: string }, [string, string]>("SELECT cred FROM account_creds WHERE user_id = ? AND pk = ?").get(owner, pk) : null;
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
  const row = revoked() ? db.query<{ revoked: string | null }, [string]>("SELECT revoked FROM account_keys WHERE root_pk = ?").get(root) : null;
  return row?.revoked ? JSON.parse(row.revoked) as Revocations : null;
}
export const legacyRelayAt = (owner: string) => relay() ? db.query<{ at: number }, [string]>("SELECT at FROM account_relay WHERE user_id = ?").get(owner)?.at ?? 0 : 0;
export const forgetLegacyRelay = (owner: string) => { if (relay()) db.query("DELETE FROM account_relay WHERE user_id = ?").run(owner); };
