import { describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { canonicalManifest, keyFingerprint, signManifest, trustedReleaseKeys, verifySignedRelease, type ReleaseManifest } from "./release.ts";

function makeKey(id: string) {
  const sk = ed25519.utils.randomSecretKey();
  const pk = ed25519.getPublicKey(sk);
  return { id, secHex: Buffer.from(sk).toString("hex"), pubHex: Buffer.from(pk).toString("hex") };
}

describe("Ed25519 signed release manifests", () => {
  const k1 = makeKey("primary");
  const k2 = makeKey("backup");
  const keys = [{ id: k1.id, pubHex: k1.pubHex }, { id: k2.id, pubHex: k2.pubHex }];

  const baseManifest = (overrides: Partial<ReleaseManifest> = {}): ReleaseManifest => ({
    version: "0.4.0",
    protocol: 20,
    minDaemonProtocol: 20,
    releaseSeq: 10,
    issuedAt: 1_700_000_000_000,
    expiresAt: 1_700_086_400_000,
    platforms: {
      "linux-x64": { sha256: "a".repeat(64), size: 12345 },
      "windows-x64": { sha256: "b".repeat(64), size: 67890 },
    },
    ...overrides,
  });

  test("canonicalizes deterministically and verifies primary and backup keys", async () => {
    const m = baseManifest();
    const signed = signManifest(m, k1.id, k1.secHex);
    const verified = verifySignedRelease(signed, { keys, now: 1_700_000_010_000 });
    expect(verified.version).toBe("0.4.0");
    expect(verified.releaseSeq).toBe(10);

    // Shuffled platform key order still matches identical canonical digest
    const reordered: ReleaseManifest = {
      ...m,
      platforms: { "windows-x64": m.platforms["windows-x64"]!, "linux-x64": m.platforms["linux-x64"]! },
    };
    expect(canonicalManifest(reordered)).toBe(canonicalManifest(m));

    // Backup key verifies cleanly for rotation
    const signedByBackup = signManifest(m, k2.id, k2.secHex);
    expect(verifySignedRelease(signedByBackup, { keys, now: 1_700_000_010_000 }).version).toBe("0.4.0");

    // Out-of-band SHA-256 fingerprint has colon-separated 32 bytes
    const fp = await keyFingerprint(k1.pubHex);
    expect(fp).toMatch(/^([0-9a-f]{2}:){31}[0-9a-f]{2}$/);
    expect(trustedReleaseKeys().length).toBeGreaterThanOrEqual(2);
  });

  test("blocks tampered manifests, revoked keys, expired builds, and rollbacks", () => {
    const m = baseManifest();
    const signed = signManifest(m, k1.id, k1.secHex);

    // Tampered binary hash
    const tampered = { ...signed, manifest: { ...m, platforms: { ...m.platforms, "linux-x64": { sha256: "f".repeat(64), size: 12345 } } } };
    expect(() => verifySignedRelease(tampered, { keys, now: 1_700_000_010_000 })).toThrow(/signature verification failed/);

    // Expired manifest (replay protection)
    expect(() => verifySignedRelease(signed, { keys, now: m.expiresAt + 1 })).toThrow(/expired/);

    // Monotonic releaseSeq downgrade blocked (rollback protection)
    expect(() => verifySignedRelease(signed, { keys, minSeq: 11, now: 1_700_000_010_000 })).toThrow(/rollback blocked/);

    // Revoked key rejected
    const revokedKeys = [{ id: k1.id, pubHex: k1.pubHex, revoked: true }, { id: k2.id, pubHex: k2.pubHex }];
    expect(() => verifySignedRelease(signed, { keys: revokedKeys, now: 1_700_000_010_000 })).toThrow(/untrusted or revoked/);
  });
});
