import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { signManifest } from "../shared/release.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-upd-"));
const saved = {
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  DOROKO_RELEASE_PUBKEYS: process.env.DOROKO_RELEASE_PUBKEYS,
};
process.env.LOCALAPPDATA = tmp;
process.env.XDG_CONFIG_HOME = tmp;
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;

const sk = ed25519.utils.randomSecretKey();
const pkHex = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
process.env.DOROKO_RELEASE_PUBKEYS = JSON.stringify([{ id: "test-key", pubHex: pkHex }]);

const { configDir } = await import("./paths.ts");
const { getKey, setKey, setUpdates } = await import("./policycli.ts");
const { assertSafeExecution, authorizeRelease, isServiceAccountSid, verifyReleaseManifest } = await import("./update.ts");

mkdirSync(configDir(), { recursive: true });

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete (process.env as any)[k];
    else (process.env as any)[k] = v;
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe("signed update policy & safety verification", () => {
  test("updates.requireSignature defaults on, is controllable locally, and rejects unsigned manifests", () => {
    expect(getKey("updates.requireSignature")).toBe(true);
    expect(() => verifyReleaseManifest({
      version: "1.0.0", protocol: 20, minDaemonProtocol: 20, platforms: { "linux-x64": { sha256: "a".repeat(64), size: 100 } },
    })).toThrow(/lacks an Ed25519 signature/);

    const signed = signManifest({
      version: "1.0.0", protocol: 20, minDaemonProtocol: 20, releaseSeq: 5,
      issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000,
      platforms: { "linux-x64": { sha256: "a".repeat(64), size: 100 } },
    }, "test-key", Buffer.from(sk).toString("hex"));

    const ok = verifyReleaseManifest({
      version: "1.0.0", protocol: 20, minDaemonProtocol: 20,
      platforms: signed.manifest.platforms,
      signed,
    });
    expect(ok.seq).toBe(5);
    expect(ok.keyId).toBe("test-key");

    // Local override allows unsigned builds for self-hosted dev when toggled explicitly
    setUpdates({ requireSignature: false });
    expect(getKey("updates.requireSignature")).toBe(false);
    const bare = { version: "1.0.0", protocol: 20, minDaemonProtocol: 20, platforms: signed.manifest.platforms };
    // ...but only for the person at the device; and from outside a signature alone is not enough either
    expect(() => authorizeRelease(bare, "device")).not.toThrow();
    expect(() => authorizeRelease(bare, "auto")).toThrow(/lacks an Ed25519 signature/);
    expect(() => authorizeRelease(bare, { approval: undefined })).toThrow(/lacks an Ed25519 signature/);
    expect(() => authorizeRelease({ ...bare, signed }, "auto")).not.toThrow();
    expect(() => authorizeRelease({ ...bare, signed }, { approval: undefined })).toThrow(/not authorized for an account key|need approval/);
    setKey("updates.requireSignature", "on");
    expect(getKey("updates.requireSignature")).toBe(true);
  });

  test("assertSafeExecution succeeds for normal user context, whatever USERNAME claims", () => {
    const was = process.env.USERNAME;
    process.env.USERNAME = "SYSTEM"; // a parent process can set this; the real account comes from the token
    try { expect(() => assertSafeExecution()).not.toThrow(); } finally { if (was === undefined) delete process.env.USERNAME; else process.env.USERNAME = was; }
  });

  test("service accounts are recognised by SID, not by their (translated) names", () => {
    for (const sid of ["S-1-5-18", "S-1-5-19", "S-1-5-20"]) expect(isServiceAccountSid(sid)).toBe(true);
    for (const sid of ["S-1-5-21-1004336348-1177238915-682003330-1001", "S-1-5-180", "S-1-5-1"]) expect(isServiceAccountSid(sid)).toBe(false);
  });
});
