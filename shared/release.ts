import { ed25519 } from "@noble/curves/ed25519.js";
import { platformKeys } from "./platform.ts";

/**
 * Ed25519 signed release manifests for Doroko daemon binaries & installers.
 *
 * Security invariants:
 *   - Only public keys live here (private keys stay off-server and off-laptop, in CI secret store or hardware key).
 *   - Includes two key slots (`keyId` + backup key) so keys can rotate cleanly; revoked/unknown keyIds are rejected.
 *   - Signed canonical manifest binds `version`, `protocol`, `minDaemonProtocol`, monotonic `releaseSeq`,
 *     `issuedAt`, `expiresAt`, and per-platform SHA-256 + byte size to prevent tampering, rollback, and replay.
 *   - Always verify: Ed25519 signature -> monotonic seq & expiry -> binary SHA-256 -> binary size BEFORE swapping/running.
 */

export type ReleaseAsset = { sha256: string; size: number };
export type ReleasePublicKey = { id: string; pubHex: string; revoked?: boolean };
export type ReleaseManifest = {
  version: string;
  protocol: number;
  minDaemonProtocol: number;
  releaseSeq: number;
  issuedAt: number;
  expiresAt: number;
  platforms: Record<string, ReleaseAsset>;
  keys?: ReleasePublicKey[];
};
export type SignedRelease = {
  manifest: ReleaseManifest;
  keyId: string;
  sigHex: string;
};

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const KEY_ID = /^[a-zA-Z0-9._-]{2,64}$/;
const VER = /^[0-9A-Za-z.+-]{1,32}$/;

/**
 * Built-in Ed25519 release verification keyring (primary + offline backup rotation key).
 * CI release workflows inject the production keyring at compile time via `DOROKO_RELEASE_PUBKEYS`.
 * Replace these defaults with your own offline/CI public keys before cutting production releases (see SECURITY.md).
 */
export const DEFAULT_RELEASE_KEYS: ReleasePublicKey[] = [
  { id: "doroko-2026-primary", pubHex: "40246009febbab94850edcdfdbbd5918805e9624a81e1950f6d2f627b9826edf" },
  { id: "doroko-2026-backup", pubHex: "452211e26f93797364d782384c44df98bf5cc21e6908345f528e0401b9723a30" },
];

export function parsePublicKeys(raw: unknown): ReleasePublicKey[] {
  if (!Array.isArray(raw)) return [];
  const out: ReleasePublicKey[] = [];
  for (const k of raw) {
    if (!k || typeof k !== "object") continue;
    const o = k as Record<string, unknown>;
    if (typeof o.id === "string" && KEY_ID.test(o.id) && typeof o.pubHex === "string" && HEX64.test(o.pubHex.toLowerCase())) {
      out.push({ id: o.id, pubHex: o.pubHex.toLowerCase(), ...(o.revoked === true ? { revoked: true } : {}) });
    }
  }
  return out;
}

export function trustedReleaseKeys(extraKeys: ReleasePublicKey[] = []): ReleasePublicKey[] {
  const fromEnv = process.env.DOROKO_RELEASE_PUBKEYS;
  let base = DEFAULT_RELEASE_KEYS;
  if (fromEnv) {
    try {
      const parsed = parsePublicKeys(JSON.parse(fromEnv));
      if (parsed.length) base = parsed;
    } catch { /* keep defaults on invalid env override */ }
  }
  const byId = new Map<string, ReleasePublicKey>();
  for (const k of base) byId.set(k.id, { ...k });
  for (const k of extraKeys) byId.set(k.id, { ...k });
  return [...byId.values()];
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Out-of-band SHA-256 fingerprint of an Ed25519 public key (hex pairs separated by colons). */
export async function keyFingerprint(pubHex: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(hexToBytes(pubHex))));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(":");
}

/** Canonical deterministic JSON representation of `manifest` so two serializers always produce identical signed bytes. */
export function canonicalManifest(m: ReleaseManifest): string {
  const platforms: Record<string, ReleaseAsset> = {};
  for (const k of Object.keys(m.platforms).sort()) {
    const a = m.platforms[k]!;
    platforms[k] = { sha256: a.sha256.toLowerCase(), size: a.size };
  }
  const ordered: Record<string, unknown> = {
    expiresAt: m.expiresAt,
    issuedAt: m.issuedAt,
    ...(m.keys ? { keys: m.keys.map((k) => ({ id: k.id, pubHex: k.pubHex.toLowerCase(), ...(k.revoked ? { revoked: true } : {}) })).sort((a, b) => a.id.localeCompare(b.id)) } : {}),
    minDaemonProtocol: m.minDaemonProtocol,
    platforms,
    protocol: m.protocol,
    releaseSeq: m.releaseSeq,
    version: m.version,
  };
  return JSON.stringify(ordered);
}

export function validateSignedReleaseShape(v: unknown): v is SignedRelease {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.keyId !== "string" || !KEY_ID.test(o.keyId)) return false;
  if (typeof o.sigHex !== "string" || !HEX128.test(o.sigHex.toLowerCase())) return false;
  const m = o.manifest as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object" || Array.isArray(m)) return false;
  if (typeof m.version !== "string" || !VER.test(m.version)) return false;
  if (!Number.isSafeInteger(m.protocol) || (m.protocol as number) < 1) return false;
  if (!Number.isSafeInteger(m.minDaemonProtocol) || (m.minDaemonProtocol as number) < 1) return false;
  if (!Number.isSafeInteger(m.releaseSeq) || (m.releaseSeq as number) < 1) return false;
  if (!Number.isSafeInteger(m.issuedAt) || !Number.isSafeInteger(m.expiresAt) || (m.expiresAt as number) <= (m.issuedAt as number)) return false;
  if (!m.platforms || typeof m.platforms !== "object" || Array.isArray(m.platforms)) return false;
  for (const [k, asset] of Object.entries(m.platforms as Record<string, unknown>)) {
    if (!KEY_ID.test(k) || !asset || typeof asset !== "object") return false;
    const a = asset as Record<string, unknown>;
    if (typeof a.sha256 !== "string" || !HEX64.test(a.sha256.toLowerCase())) return false;
    if (!Number.isSafeInteger(a.size) || (a.size as number) <= 0) return false;
  }
  if (m.keys !== undefined) {
    const parsed = parsePublicKeys(m.keys);
    if (!Array.isArray(m.keys) || parsed.length !== m.keys.length || !parsed.some((x) => !x.revoked)) return false;
  }
  return true;
}

/** Sign a release manifest using a 32-byte Ed25519 seed/secret key hex string. */
export function signManifest(manifest: ReleaseManifest, keyId: string, secretHex: string): SignedRelease {
  if (!KEY_ID.test(keyId)) throw new Error("invalid keyId");
  if (!HEX64.test(secretHex.toLowerCase())) throw new Error("release signing key must be 32-byte hex (64 hex chars)");
  const msg = new TextEncoder().encode(canonicalManifest(manifest));
  const sig = ed25519.sign(msg, hexToBytes(secretHex.toLowerCase()));
  return { manifest, keyId, sigHex: bytesToHex(sig) };
}

/** Verify signature, expiry, and optional anti-rollback releaseSeq strictly BEFORE touching any downloaded binary. */
export function verifySignedRelease(
  signed: unknown,
  opts: { keys?: ReleasePublicKey[]; minSeq?: number; now?: number } = {},
): ReleaseManifest {
  if (!validateSignedReleaseShape(signed)) throw new Error("invalid signed release manifest structure");
  const m = signed.manifest;
  const now = opts.now ?? Date.now();
  if (m.expiresAt <= now) throw new Error(`signed release expired at ${new Date(m.expiresAt).toISOString()} (replay blocked)`);
  if (opts.minSeq !== undefined && m.releaseSeq < opts.minSeq) {
    throw new Error(`release rollback blocked (manifest releaseSeq ${m.releaseSeq} < installed ${opts.minSeq})`);
  }
  const keys = opts.keys ?? trustedReleaseKeys();
  const key = keys.find((k) => k.id === signed.keyId);
  if (!key || key.revoked) throw new Error(`untrusted or revoked release signing key "${signed.keyId}"`);

  const msg = new TextEncoder().encode(canonicalManifest(m));
  let ok = false;
  try {
    ok = ed25519.verify(hexToBytes(signed.sigHex.toLowerCase()), msg, hexToBytes(key.pubHex.toLowerCase()));
  } catch {
    ok = false;
  }
  if (!ok) throw new Error(`release signature verification failed for key "${signed.keyId}"`);
  return m;
}

/**
 * Verify a connecting daemon binary on `/ws/device` (`hello`).
 * Accepts either a SHA-256 match against the server's current signed release manifest or a valid
 * `signed` manifest (`release.sig.json`) verified against `keys` whose binary checksum, version,
 * and protocol match what the connecting daemon reports.
 */
export function verifyConnectingDaemon(opts: {
  version: string;
  protocol: number;
  os: string;
  arch: string;
  exeSha256?: string;
  signed?: SignedRelease;
  serverRelease: SignedRelease | null;
  keys: ReleasePublicKey[];
  now?: number;
}): string | null {
  if (!opts.serverRelease) return "server has no signed release manifest; daemon signature verification unavailable";
  const plats = platformKeys(opts.os, opts.arch);
  if (!plats.length) return "unsupported daemon platform";
  const sha = opts.exeSha256?.trim().toLowerCase();
  if (!sha || !HEX64.test(sha)) return "unsigned daemon binary (missing binary checksum); run doroko update or reinstall";

  const cur = opts.serverRelease.manifest;
  const matches = (m: ReleaseManifest) => plats.some((p) => m.platforms[p]?.sha256.toLowerCase() === sha); // the binary's own checksum says which flavour it is
  if (matches(cur) && cur.version === opts.version && cur.protocol === opts.protocol) {
    return null;
  }

  if (opts.signed) {
    try {
      const m = verifySignedRelease(opts.signed, { keys: opts.keys, now: opts.now });
      if (!matches(m)) return "daemon binary checksum does not match its signed manifest";
      if (m.version !== opts.version || m.protocol !== opts.protocol) return "daemon version/protocol disagrees with its signed manifest";
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : "invalid daemon release signature";
    }
  }
  return "daemon binary is not signed by a trusted release key; run doroko update or reinstall";
}
