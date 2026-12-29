import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { clientAllowed, clientProofText, clientSdpText, credId, credValid, inboxValid, keepsRemoved, parseAccountCode, pqRootHash, pqRootValid, revocationsValid, type AccountCred, type ClientProof, type InboxRecord, type PqRoot, type PqRootKey, type Revocations } from "../shared/account.ts";
import { newPairCode, deviceContext, respondPair } from "../shared/pairing.ts";
import { fingerprint } from "../shared/fingerprint.ts";
import type { PqOffer } from "../shared/pqc.ts";
import type { SignedRelease } from "../shared/release.ts";
import { approvalProblem } from "../shared/updateapproval.ts";
import type { RecoveryCopy } from "../shared/recovery.ts";
import * as activity from "./activity.ts";
import { loadConfig } from "./config.ts";
import { configDir } from "./paths.ts";
import { identity, replica } from "./peerruntime.ts";

/**
 * Which account this device belongs to, cryptographically (shared/account.ts). Once a root is pinned here, a dashboard session is accepted
 * only from a browser holding a credential under it, and the server can no longer send its own requests beyond what its features need.
 *
 * The owner sets the expected root locally before a browser can pin this device's signed credential. A root
 * that was pinned can only be changed here, on the device: `doroko account reset`. A browser always checks the device's credential against
 * its own account's root, so a device pinned to anyone else is refused, never used.
 *
 * The account's post-quantum root is pinned beside it, once: from the account code when the device is authorized, or for a device from before
 * those keys from the record its trusted browsers carry. After that nothing signed with Ed25519 alone is accepted, and only a reset undoes it.
 */
type State = { v: 1; acct: string; cred: AccountCred; revoked?: Revocations; inbox?: InboxRecord; pqRoot?: PqRoot };
const file = () => join(configDir(), "account.json");
let cache: { at: number; s: State | null } | undefined;
let changed: () => void = () => {};
/** Told when this device's credential or the list of removed keys changed: the server only knows what it is shown. */
export const onChange = (f: () => void) => { changed = f; };

export function state(): State | null {
  if (cache && Date.now() - cache.at < 2000) return cache.s;
  let s: State | null = null;
  try {
    const j = JSON.parse(readFileSync(file(), "utf8"));
    // What this file holds was checked in full when it arrived. Records from before the post-quantum root stay (dropping an old revocation list
    // would let a revoked browser back in), but a post-quantum root that does not check out means no account at all, never a weaker one.
    if (j?.v === 1 && typeof j.acct === "string" && credValid(j.cred, j.acct, "device", null, null) && (j.pqRoot === undefined || pqRootValid(j.pqRoot, j.acct))) s = { v: 1, acct: j.acct, cred: j.cred, ...(revocationsValid(j.revoked, j.acct, null) ? { revoked: j.revoked } : {}), ...(inboxValid(j.inbox, j.acct, null) ? { inbox: j.inbox } : {}), ...(j.pqRoot ? { pqRoot: j.pqRoot } : {}) };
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
  changed();
}

export const pinned = () => state()?.acct ?? null;
const pqOf = (s: State | null): PqRootKey => s?.pqRoot?.pk ?? null;

// ---------------- the account this device's owner said it belongs to (typed here, never from the server) ----------------
const pairFile = () => join(configDir(), "account-pair.json");
/** `pairing`: the one that comes from a setup code (shared/setup.ts). */
export function issuePairCode(acct: string, pairing = newPairCode()) {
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
function expectation(): { acct: string; pqHash?: string } | null {
  try {
    const j = JSON.parse(readFileSync(expectFile(), "utf8")), key = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
    return key(j?.acct) && (j.pqHash === undefined || key(j.pqHash)) ? { acct: j.acct, ...(j.pqHash ? { pqHash: j.pqHash } : {}) } : null;
  } catch { return null; }
}
export const expected = (): string | null => expectation()?.acct ?? null;
/**
 * `doroko account trust <code>` (or the install command): this device will accept being authorized only by that account. Returns the
 * pairing code to enter in the dashboard.
 */
export function trust(code: string): { acct: string; fingerprint: string; pairing: string } {
  const keys = parseAccountCode(code);
  if (!keys) throw new Error("that is not an account code (copy it again from the dashboard: it has a check that catches typos)");
  const { acct } = keys, cur = state();
  if (cur && cur.acct !== acct) throw new Error("this device already belongs to another account key; to move it, first run: doroko account reset");
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = expectFile() + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify({ v: 1, ...keys }), { mode: 0o600 });
    renameSync(tmp, expectFile());
  } finally { rmSync(tmp, { force: true }); }
  return { acct, fingerprint: fingerprint(acct), pairing: issuePairCode(acct) };
}

/** Pin (or refresh) this device's credential. The first one pins the root; afterwards only credentials under that same root are taken. */
export function pin(cred: unknown, revoked?: unknown, inbox?: unknown, pqRoot?: unknown): { acct: string; fingerprint: string } {
  if (!credValid(cred, (cred as AccountCred)?.acct ?? "", "device", null, null)) throw new Error("not a valid device credential");
  const me = identity().publicHex, dev = loadConfig().deviceId;
  if (cred.pk !== me || cred.dev !== dev) throw new Error("that credential is for another device");
  const cur = state();
  if (cur && cur.acct !== cred.acct) throw new Error("this device belongs to another account; to move it, run on the device: doroko account reset");
  // both sides: the device's owner told it which account (here, not over the network); the browser checked the pairing code
  if (!cur && expected() !== cred.acct) throw new Error("On the device, run the account trust command shown in the dashboard to approve this account.");
  const offered = pqRootValid(pqRoot, cred.acct) ? pqRoot : undefined;
  const pqHash = cur ? undefined : expectation()?.pqHash;
  if (pqHash && (!offered || pqRootHash(offered.pk) !== pqHash)) throw new Error("the account's post-quantum key is not the one in the account code this device was given");
  if (cur?.pqRoot && offered && offered.pk !== cur.pqRoot.pk) throw new Error("this device already has another post-quantum key for its account; to replace it, run on the device: doroko account reset");
  const root = cur?.pqRoot ?? offered, pq = root?.pk ?? null;
  if (pq && (!credValid(cred, cred.acct, "device", null, pq) || cred.pq?.pk !== identity().pq.pk)) throw new Error("that credential has no valid post-quantum signature for this device");
  const r = revocationsValid(revoked, cred.acct, pq) && (!cur?.revoked || (revoked.seq >= cur.revoked.seq && keepsRemoved(cur.revoked, revoked))) ? revoked : cur?.revoked;
  if (r?.revoked.includes(cred.pk)) throw new Error("this device's credential was revoked");
  const ib = inboxValid(inbox, cred.acct, pq) ? inbox : cur?.acct === cred.acct ? cur.inbox : undefined;
  save({ v: 1, acct: cred.acct, cred, ...(r ? { revoked: r } : {}), ...(ib ? { inbox: ib } : {}), ...(root ? { pqRoot: root } : {}) });
  if (!cur) activity.note("device_authorized", `This device now belongs to account key ${fingerprint(cred.acct)}`);
  return { acct: cred.acct, fingerprint: fingerprint(cred.acct) };
}

/** A newer signed revocation list for the pinned account (older or foreign ones are ignored). */
export function revoke(r: unknown): { seq: number } {
  const cur = state();
  if (!cur) throw new Error("this device has no account key yet");
  if (!revocationsValid(r, cur.acct, pqOf(cur))) throw new Error("not a valid revocation list for this device's account");
  if (cur.revoked && r.seq <= cur.revoked.seq) return { seq: cur.revoked.seq };
  if (!keepsRemoved(cur.revoked, r)) throw new Error("that list lacks keys that were removed before");
  save({ ...cur, revoked: r });
  const more = r.revoked.length - (cur.revoked?.revoked.length ?? 0);
  if (more > 0) activity.note("access_revoked", `${more} more no longer trusted by this account`);
  return { seq: r.seq };
}

/**
 * The account's post-quantum root, for a device authorized before there was one: its Ed25519 root signed the record. Taken once; from
 * then on browsers and devices without a post-quantum credential are refused here. This device's own new credential arrives with `pin`.
 */
export function setPqRoot(r: unknown) {
  const cur = state();
  if (!cur || cur.pqRoot || !pqRootValid(r, cur.acct)) return;
  save({ ...cur, pqRoot: r });
  activity.note("account_pq_enabled");
}

/** The account's inbox key, signed by its root (ignored when it is not this device's account). */
export function setInbox(r: unknown) {
  const cur = state();
  if (!cur || !inboxValid(r, cur.acct, pqOf(cur))) return false;
  if (cur.inbox?.sig === r.sig && (cur.inbox.pq || !r.pq)) return true;
  save({ ...cur, inbox: r });
  return true;
}
/** Where this device seals what it tells its owner (null: no inbox key yet). */
export const inboxKey = () => state()?.inbox?.pub ?? null;

export function status() {
  const s = state(), pqpk = identity().pq.pk; // read by the authorizing browser, over a session this device's Ed25519 key signed
  return s ? { acct: s.acct, fingerprint: fingerprint(s.acct), cred: s.cred, seq: s.revoked?.seq ?? 0, pqpk, pq: !!s.pqRoot && !!s.cred.pq } : { acct: null, expect: expected(), pqpk };
}

/** `doroko account reset`, on the device only. */
export function reset() { rmSync(join(configDir(), "meet.json"), { force: true }); rmSync(join(configDir(), "catchup.json"), { force: true }); rmSync(file(), { force: true }); rmSync(expectFile(), { force: true }); rmSync(pairFile(), { force: true }); cache = undefined; }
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
  if (!clientAllowed(proof, s.acct, s.revoked ?? null, clientProofText(loadConfig().deviceId, scope, offer), pqOf(s))) { activity.browserRefused(); throw new Error(REFUSED); }
  if (scope === "rpc") { activity.browserIn(proof); remember((proof as ClientProof).cred); }
  return true;
}
/** The account's browsers are known by having been here: the devices keep that list between them. */
const met = new Set<string>();
function remember(cred: AccountCred) {
  if (met.has(cred.sig)) return;
  met.add(cred.sig);
  setTimeout(() => { try { replica().addBrowsers([cred]); } catch { met.delete(cred.sig); /* at its next session */ } }, 0);
}
/**
 * What a browser and this device each know of the account: credentials (by the start of their signature) and the list of removed keys.
 * `want`: those the browser has and this device does not. `copyAt`: when the recovery copy each has was made; the newer one goes over.
 */
export function record(p: { have: string[]; seq: number; copyAt: number; copy?: RecoveryCopy; add?: AccountCred[] }) {
  const s = state();
  if (!s) throw new Error(NOT_AUTHORIZED);
  const r = replica();
  if (p.add?.length) r.addCreds(p.add);
  if (p.copy) r.addRecovery(p.copy);
  const { members, browsers = [], recovery } = r.snapshot(), all = [...members, ...browsers], here = new Set(all.map(credId)), there = new Set(p.have);
  return { creds: all.filter((c) => !there.has(credId(c))), want: p.have.filter((id) => !here.has(id)), seq: s.revoked?.seq ?? 0, ...(s.revoked && s.revoked.seq >= p.seq ? { revoked: s.revoked } : {}),
    copyAt: recovery?.iat ?? 0, ...(recovery && recovery.iat > p.copyAt ? { copy: recovery } : {}) };
}
/** Gate for the desktop, whose session starts from a WebRTC offer. */
export function requireClientSdp(proof: unknown, scope: string, sdp: string) {
  const s = state();
  if (!s) throw new Error(NOT_AUTHORIZED);
  const h = createHash("sha256").update(sdp).digest("hex");
  if (!clientAllowed(proof, s.acct, s.revoked ?? null, clientSdpText(loadConfig().deviceId, scope, h), pqOf(s))) throw new Error(REFUSED);
}
/** Every install needs a trusted browser of the account pinned on this device. */
export function requireUpdateApproval(approval: unknown, signed: SignedRelease, cliRequest?: string) {
  const s = state();
  if (!s) throw new Error(NOT_AUTHORIZED);
  const why = approvalProblem(approval, { dev: loadConfig().deviceId, signed, acct: s.acct, revoked: s.revoked ?? null, pqRoot: pqOf(s), cliRequest });
  if (why) throw new Error(why);
  activity.note("update_approved", `v${signed.manifest.version} by ${(approval as { client: ClientProof }).client.cred.label}`, { who: `${signed.manifest.version}:${(approval as { iat: number }).iat}`, quietMs: 86400_000 }); // checked more than once on its way
}
