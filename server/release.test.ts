import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  derivePublicKeyHex, nextReleaseSeq, packDaemonDir, resolveBuildSigningConfig, scanDaemonDir, signDaemonDir, verifyDaemonDir,
} from "../scripts/release.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-relbuild-"));

afterAll(() => {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe("Frontrunner build-time release signing helpers", () => {
  test("derives public key from DOROKO_RELEASE_PRIVATE_KEY alone and respects DOROKO_RELEASE_PUBKEYS", () => {
    const sk = Buffer.from(ed25519.utils.randomSecretKey()).toString("hex");
    const pk = derivePublicKeyHex(sk);

    expect(resolveBuildSigningConfig({})).toBeNull();

    const single = resolveBuildSigningConfig({ DOROKO_RELEASE_PRIVATE_KEY: sk });
    expect(single).not.toBeNull();
    expect(single!.keyId).toBe("doroko-prod-1");
    expect(single!.pubKeys).toEqual([{ id: "doroko-prod-1", pubHex: pk }]);

    const multi = resolveBuildSigningConfig({
      DOROKO_RELEASE_PRIVATE_KEY: sk,
      DOROKO_RELEASE_PUBKEYS: JSON.stringify([{ id: "doroko-rot-2", pubHex: pk }]),
    });
    expect(multi!.keyId).toBe("doroko-rot-2");
    expect(multi!.pubKeys).toEqual([{ id: "doroko-rot-2", pubHex: pk }]);
  });

  test("signs, verifies, scans binaries, and keeps releaseSeq strictly monotonic", () => {
    const sk = Buffer.from(ed25519.utils.randomSecretKey()).toString("hex");
    const dataDir = join(tmp, "data");
    const distDir = join(tmp, "dist");
    const daemonDir = join(distDir, "daemon");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(daemonDir, { recursive: true });
    writeFileSync(join(daemonDir, "doroko-daemon-linux-x64"), Buffer.from("fake-elf-binary"));

    const env = { DOROKO_RELEASE_PRIVATE_KEY: sk, DOROKO_DATA: dataDir, DOROKO_DIST: distDir };
    const cfg = resolveBuildSigningConfig(env)!;

    expect(scanDaemonDir(daemonDir, cfg.secretHex)).toBe(1);

    const s1 = signDaemonDir({ dir: daemonDir, keyId: cfg.keyId, secretHex: cfg.secretHex, keys: cfg.pubKeys, env });
    const v1 = verifyDaemonDir(daemonDir, cfg.pubKeys);
    expect(v1.manifest.releaseSeq).toBe(s1.manifest.releaseSeq);
    expect(v1.keyId).toBe("doroko-prod-1");
    expect(Number(readFileSync(join(dataDir, "release-seq"), "utf8").trim())).toBe(s1.manifest.releaseSeq);

    // Packed for the server, it is still the same signed program
    packDaemonDir(daemonDir);
    expect(verifyDaemonDir(daemonDir, cfg.pubKeys).manifest.releaseSeq).toBe(s1.manifest.releaseSeq);
    expect(scanDaemonDir(daemonDir, cfg.secretHex)).toBe(1);

    // Rapid second deploy within the same second still gets seq >= prev + 1
    const seq2 = nextReleaseSeq(daemonDir, env);
    expect(seq2).toBe(s1.manifest.releaseSeq + 1);
    const s2 = signDaemonDir({ dir: daemonDir, keyId: cfg.keyId, secretHex: cfg.secretHex, keys: cfg.pubKeys, env });
    expect(s2.manifest.releaseSeq).toBeGreaterThan(s1.manifest.releaseSeq);

    // Secret scan catches leaked private key material
    writeFileSync(join(daemonDir, "doroko-daemon-windows-x64.exe"), Buffer.from(`oops-${cfg.secretHex}-leaked`));
    expect(() => scanDaemonDir(daemonDir, cfg.secretHex)).toThrow(/signing private key leaked/);
  });
});
