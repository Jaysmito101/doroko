import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { clientAllowed, clientProofText, clientSdpText, credValid, inboxValid, revocationsValid, type AccountCred, type InboxRecord, type Revocations } from "../shared/account.ts";
import { fingerprint } from "../shared/fingerprint.ts";
import type { PqOffer } from "../shared/pqc.ts";
import { loadConfig } from "./config.ts";
import { configDir } from "./paths.ts";
import { identity } from "./peerruntime.ts";

/**
 * Which account this device belongs to, cryptographically (shared/account.ts). Once a root is pinned here, a dashboard session is accepted
 * only from a browser holding a credential under it, and the server can no longer send its own requests beyond what its features need.
 *
 * The first root is pinned over a dashboard session (trust on first use): a browser of the account sends this device's credential. A root
 * that was pinned can only be changed here, on the device: `doroko account reset`. A browser always checks the device's credential against
 * its own account's root, so a device pinned to anyone else is refused, never used.
 */
type State = { v: 1; acct: string; cred: AccountCred; revoked?: Revocations; inbox?: InboxRecord };
const file = () => join(configDir(), "account.json");
let cache: { at: number; s: State | null } | undefined;

export function state(): State | null {
  if (cache && Date.now() - cache.at < 2000) return cache.s;
  let s: State | null = null;
  try {
    const j = JSON.parse(readFileSync(file(), "utf8"));
    if (j?.v === 1 && typeof j.acct === "string" && credValid(j.cred, j.acct, "device")) s = { v: 1, acct: j.acct, cred: j.cred, ...(revocationsValid(j.revoked, j.acct) ? { revoked: j.revoked } : {}), ...(inboxValid(j.inbox, j.acct) ? { inbox: j.inbox } : {}) };
  } catch { /* none */ }
  cache = { at: Date.now(), s };
  return s;
}
function save(s: State) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = file() + ".tmp";
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, file());
  cache = undefined;
}

export const pinned = () => state()?.acct ?? null;

/** Pin (or refresh) this device's credential. The first one pins the root; afterwards only credentials under that same root are taken. */
export function pin(cred: unknown, revoked?: unknown, inbox?: unknown): { acct: string; fingerprint: string } {
  if (!credValid(cred, (cred as AccountCred)?.acct ?? "", "device")) throw new Error("not a valid device credential");
  const me = identity().publicHex, dev = loadConfig().deviceId;
  if (cred.pk !== me || cred.dev !== dev) throw new Error("that credential is for another device");
  const cur = state();
  if (cur && cur.acct !== cred.acct) throw new Error("this device belongs to another account; to move it, run on the device: doroko account reset");
  const r = revocationsValid(revoked, cred.acct) && (!cur?.revoked || revoked.seq >= cur.revoked.seq) ? revoked : cur?.revoked;
  if (r?.revoked.includes(cred.pk)) throw new Error("this device's credential was revoked");
  const ib = inboxValid(inbox, cred.acct) ? inbox : cur?.acct === cred.acct ? cur.inbox : undefined;
  save({ v: 1, acct: cred.acct, cred, ...(r ? { revoked: r } : {}), ...(ib ? { inbox: ib } : {}) });
  return { acct: cred.acct, fingerprint: fingerprint(cred.acct) };
}

/** A newer signed revocation list for the pinned account (older or foreign ones are ignored). */
export function revoke(r: unknown): { seq: number } {
  const cur = state();
  if (!cur) throw new Error("this device has no account key yet");
  if (!revocationsValid(r, cur.acct)) throw new Error("not a valid revocation list for this device's account");
  if (cur.revoked && r.seq <= cur.revoked.seq) return { seq: cur.revoked.seq };
  save({ ...cur, revoked: r });
  return { seq: r.seq };
}

/** The account's inbox key, signed by its root (ignored when it is not this device's account). */
export function setInbox(r: unknown) {
  const cur = state();
  if (!cur || !inboxValid(r, cur.acct)) return false;
  if (cur.inbox?.sig === r.sig) return true;
  save({ ...cur, inbox: r });
  return true;
}
/** Where this device seals what it tells its owner (null: no inbox key yet). */
export const inboxKey = () => state()?.inbox?.pub ?? null;

export function status() {
  const s = state();
  return s ? { acct: s.acct, fingerprint: fingerprint(s.acct), cred: s.cred, seq: s.revoked?.seq ?? 0 } : { acct: null };
}

/** `doroko account reset`, on the device only. */
export function reset() { rmSync(file(), { force: true }); cache = undefined; }
export const hasState = () => existsSync(file());

const REFUSED = "This device accepts only browsers trusted for its owner's account key. Trust this browser in Account, or (on the device) see: doroko account";
export const NOT_AUTHORIZED = "This device is not authorized for its owner's account key yet: authorize it in the dashboard (Account → Account key).";
/**
 * Gate for a session with a key offer (requests, shell, remote browser). A device without an account key takes only the request session
 * (`unpinnedOk`), and on it only what authorizing it needs (daemon/rpc.ts); everything else waits until it is authorized.
 */
export function requireClient(proof: unknown, scope: string, offer: Pick<PqOffer, "mlkemPk" | "x25519Pk" | "nonce">, unpinnedOk = false) {
  const s = state();
  if (!s) { if (unpinnedOk) return; throw new Error(NOT_AUTHORIZED); }
  if (!clientAllowed(proof, s.acct, s.revoked ?? null, clientProofText(loadConfig().deviceId, scope, offer))) throw new Error(REFUSED);
}
/** Gate for the desktop, whose session starts from a WebRTC offer. */
export function requireClientSdp(proof: unknown, scope: string, sdp: string) {
  const s = state();
  if (!s) throw new Error(NOT_AUTHORIZED);
  const h = createHash("sha256").update(sdp).digest("hex");
  if (!clientAllowed(proof, s.acct, s.revoked ?? null, clientSdpText(loadConfig().deviceId, scope, h))) throw new Error(REFUSED);
}
