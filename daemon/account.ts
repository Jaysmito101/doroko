import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { clientAllowed, clientProofText, clientSdpText, credValid, inboxValid, parseAccountCode, revocationsValid, type AccountCred, type InboxRecord, type Revocations } from "../shared/account.ts";
import { newPairCode, deviceContext, respondPair } from "../shared/pairing.ts";
import { fingerprint } from "../shared/fingerprint.ts";
import type { PqOffer } from "../shared/pqc.ts";
import type { SignedRelease } from "../shared/release.ts";
import { approvalProblem } from "../shared/updateapproval.ts";
import { loadConfig } from "./config.ts";
import { configDir } from "./paths.ts";
import { identity } from "./peerruntime.ts";

/**
 * Which account this device belongs to, cryptographically (shared/account.ts). Once a root is pinned here, a dashboard session is accepted
 * only from a browser holding a credential under it, and the server can no longer send its own requests beyond what its features need.
 *
 * The owner sets the expected root locally before a browser can pin this device's signed credential. A root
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

// ---------------- the account this device's owner said it belongs to (typed here, never from the server) ----------------
const pairFile = () => join(configDir(), "account-pair.json");
export function issuePairCode(acct: string) {
  const pairing = newPairCode();
  const tmp = pairFile() + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify({ acct, pairing, expires: Date.now() + 600000 }), { mode: 0o600 });
    renameSync(tmp, pairFile());
  } finally { rmSync(tmp, { force: true }); }
  return pairing;
}

export function pairProof(challenge: string) {
  const acct = expected();
  const expired = "Run doroko account on the device for a fresh pairing code.";
  if (!acct || pinned()) throw new Error(expired);
  // Claim the code atomically across daemon processes before responding.
  const claimed = pairFile() + "." + randomUUID();
  try { renameSync(pairFile(), claimed); } catch { throw new Error(expired); }
  try {
    const saved = JSON.parse(readFileSync(claimed, "utf8"));
    if (saved.acct !== acct || !(saved.expires > Date.now())) throw new Error(expired);
    return respondPair(saved.pairing, deviceContext(acct, loadConfig().deviceId, identity().publicHex), challenge);
  } finally { rmSync(claimed, { force: true }); }
}

const expectFile = () => join(configDir(), "account-expect.json");
export function expected(): string | null {
  try { const j = JSON.parse(readFileSync(expectFile(), "utf8")); return typeof j?.acct === "string" && /^[0-9a-f]{64}$/.test(j.acct) ? j.acct : null; } catch { return null; }
}
/**
 * `doroko account trust <code>` (or the install command): this device will accept being authorized only by that account. Returns the
 * pairing code to enter in the dashboard.
 */
export function trust(code: string): { acct: string; fingerprint: string; pairing: string } {
  const acct = parseAccountCode(code);
  if (!acct) throw new Error("that is not an account code (copy it again from the dashboard: it has a check that catches typos)");
  const cur = state();
  if (cur && cur.acct !== acct) throw new Error("this device already belongs to another account key; to move it, first run: doroko account reset");
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = expectFile() + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify({ v: 1, acct }), { mode: 0o600 });
    renameSync(tmp, expectFile());
  } finally { rmSync(tmp, { force: true }); }
  return { acct, fingerprint: fingerprint(acct), pairing: issuePairCode(acct) };
}

/** Pin (or refresh) this device's credential. The first one pins the root; afterwards only credentials under that same root are taken. */
export function pin(cred: unknown, revoked?: unknown, inbox?: unknown): { acct: string; fingerprint: string } {
  if (!credValid(cred, (cred as AccountCred)?.acct ?? "", "device")) throw new Error("not a valid device credential");
  const me = identity().publicHex, dev = loadConfig().deviceId;
  if (cred.pk !== me || cred.dev !== dev) throw new Error("that credential is for another device");
  const cur = state();
  if (cur && cur.acct !== cred.acct) throw new Error("this device belongs to another account; to move it, run on the device: doroko account reset");
  // both sides: the device's owner told it which account (here, not over the network); the browser checked the pairing code
  if (!cur && expected() !== cred.acct) throw new Error("On the device, run the account trust command shown in the dashboard to approve this account.");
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
  return s ? { acct: s.acct, fingerprint: fingerprint(s.acct), cred: s.cred, seq: s.revoked?.seq ?? 0 } : { acct: null, expect: expected() };
}

/** `doroko account reset`, on the device only. */
export function reset() { rmSync(file(), { force: true }); rmSync(expectFile(), { force: true }); rmSync(pairFile(), { force: true }); cache = undefined; }
export const hasState = () => existsSync(file()) || existsSync(expectFile());

const REFUSED = "This device accepts only browsers trusted for its owner's account key. Trust this browser in Account, or (on the device) see: doroko account";
export const NOT_AUTHORIZED = "This device is not authorized for its owner's account key yet: authorize it in the dashboard (Account → Account key).";
/**
 * Gate for a session with a key offer (requests, shell, remote browser). A device without an account key takes only the request session
 * (`unpinnedOk`), and on it only what authorizing it needs (daemon/rpc.ts); everything else waits until it is authorized.
 */
export function requireClient(proof: unknown, scope: string, offer: Pick<PqOffer, "mlkemPk" | "x25519Pk" | "nonce">, unpinnedOk = false) {
  const s = state();
  if (!s) { if (unpinnedOk) return false; throw new Error(NOT_AUTHORIZED); }
  if (!clientAllowed(proof, s.acct, s.revoked ?? null, clientProofText(loadConfig().deviceId, scope, offer))) throw new Error(REFUSED);
  return true;
}
/** Gate for the desktop, whose session starts from a WebRTC offer. */
export function requireClientSdp(proof: unknown, scope: string, sdp: string) {
  const s = state();
  if (!s) throw new Error(NOT_AUTHORIZED);
  const h = createHash("sha256").update(sdp).digest("hex");
  if (!clientAllowed(proof, s.acct, s.revoked ?? null, clientSdpText(loadConfig().deviceId, scope, h))) throw new Error(REFUSED);
}
/** Gate for an update asked for from outside this device: one of the account's trusted browsers must have approved exactly this release. */
export function requireUpdateApproval(approval: unknown, signed: SignedRelease) {
  const s = state();
  if (!s) throw new Error("this device is not authorized for an account key, so nobody can approve an update for it from outside: run `doroko update` on it");
  const why = approvalProblem(approval, { dev: loadConfig().deviceId, signed, acct: s.acct, revoked: s.revoked ?? null });
  if (why) throw new Error(why);
}
