import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { DAEMON_VERSION, PROTOCOL_VERSION } from "../shared/version.ts";
import { keyFingerprint, signManifest, trustedReleaseKeys, verifySignedRelease, type ReleaseAsset, type ReleaseManifest } from "../shared/release.ts";

/**
 * Release signing, verification, CycloneDX SBOM generation, and secret-scan CLI.
 * Private keys are read ONLY from `DOROKO_RELEASE_PRIVATE_KEY` (CI secret / hardware token wrapper), never written to the repo.
 *
 * Commands:
 *   bun scripts/release.ts keygen [--id doroko-2026-primary]
 *   bun scripts/release.ts sign [--dir dist/daemon] [--seq 1] [--days 90] [--key-id doroko-2026-primary]
 *   bun scripts/release.ts verify [--dir dist/daemon]
 *   bun scripts/release.ts sbom [--out dist/sbom.cdx.json]
 *   bun scripts/release.ts scan [--dir dist/daemon]
 */

const PLATFORMS: Record<string, string> = {
  "windows-x64": "doroko-daemon-windows-x64.exe",
  "linux-x64": "doroko-daemon-linux-x64",
  "linux-arm64": "doroko-daemon-linux-arm64",
  "darwin-x64": "doroko-daemon-darwin-x64",
  "darwin-arm64": "doroko-daemon-darwin-arm64",
};

const argAfter = (args: string[], flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

async function cmdKeygen(args: string[]) {
  const id = argAfter(args, "--id") ?? "doroko-release-1";
  const sk = ed25519.utils.randomSecretKey();
  const pk = ed25519.getPublicKey(sk);
  const secHex = Buffer.from(sk).toString("hex");
  const pubHex = Buffer.from(pk).toString("hex");
  const fp = await keyFingerprint(pubHex);
  console.log(JSON.stringify({ keyId: id, pubHex, sha256Fingerprint: fp }, null, 2));
  console.error("\nStore this private key ONLY in CI secrets / hardware key store (back it up offline, NEVER commit it):");
  console.error(`DOROKO_RELEASE_PRIVATE_KEY=${secHex}`);
}

function cmdSign(args: string[]) {
  const dir = argAfter(args, "--dir") ?? "dist/daemon";
  const seq = Number(argAfter(args, "--seq") ?? process.env.DOROKO_RELEASE_SEQ ?? 1);
  const days = Number(argAfter(args, "--days") ?? 90);
  const keyId = argAfter(args, "--key-id") ?? process.env.DOROKO_RELEASE_KEY_ID ?? "doroko-2026-primary";
  const secretHex = process.env.DOROKO_RELEASE_PRIVATE_KEY?.trim() ?? "";
  if (!secretHex) throw new Error("DOROKO_RELEASE_PRIVATE_KEY is not set");
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("releaseSeq (--seq) must be a positive integer");

  const platforms: Record<string, ReleaseAsset> = {};
  for (const [plat, filename] of Object.entries(PLATFORMS)) {
    const f = join(dir, filename);
    if (!existsSync(f)) continue;
    const buf = readFileSync(f);
    platforms[plat] = { sha256: createHash("sha256").update(buf).digest("hex"), size: buf.length };
  }
  if (!Object.keys(platforms).length) throw new Error(`no daemon binaries found in ${dir}`);

  const issuedAt = Date.now();
  const expiresAt = issuedAt + Math.max(1, days) * 86_400_000;
  const manifest: ReleaseManifest = {
    version: DAEMON_VERSION,
    protocol: PROTOCOL_VERSION,
    minDaemonProtocol: PROTOCOL_VERSION,
    releaseSeq: seq,
    issuedAt,
    expiresAt,
    platforms,
    keys: trustedReleaseKeys(),
  };

  const signed = signManifest(manifest, keyId, secretHex);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(dir, "manifest.sig.json"), JSON.stringify(signed, null, 2) + "\n");
  console.log(`Signed release v${manifest.version} (seq ${seq}) in ${dir} with key "${keyId}"`);
}

function cmdVerify(args: string[]) {
  const dir = argAfter(args, "--dir") ?? "dist/daemon";
  const raw = JSON.parse(readFileSync(join(dir, "manifest.sig.json"), "utf8"));
  const m = verifySignedRelease(raw);
  for (const [plat, asset] of Object.entries(m.platforms)) {
    const f = join(dir, PLATFORMS[plat]!);
    if (!existsSync(f)) throw new Error(`missing asset ${f}`);
    const st = statSync(f);
    if (st.size !== asset.size) throw new Error(`size mismatch for ${plat}: expected ${asset.size}, got ${st.size}`);
    const got = createHash("sha256").update(readFileSync(f)).digest("hex");
    if (got !== asset.sha256) throw new Error(`sha256 mismatch for ${plat}`);
  }
  console.log(`Verified signed release v${m.version} (seq ${m.releaseSeq}, key ${raw.keyId}, ${Object.keys(m.platforms).length} binaries)`);
}

function cmdSbom(args: string[]) {
  const out = argAfter(args, "--out") ?? "dist/sbom.cdx.json";
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const components = Object.entries(deps)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, version]) => ({
      type: "library",
      name,
      version: String(version).replace(/^[\^~]/, ""),
      purl: `pkg:npm/${name.replace("@", "%40")}@${String(version).replace(/^[\^~]/, "")}`,
    }));
  const sbom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      component: { type: "application", name: pkg.name, version: pkg.version },
    },
    components,
  };
  mkdirSync(join(out, ".."), { recursive: true });
  writeFileSync(out, JSON.stringify(sbom, null, 2) + "\n");
  console.log(`Wrote CycloneDX SBOM (${components.length} packages) -> ${out}`);
}

function cmdScan(args: string[]) {
  const dir = argAfter(args, "--dir") ?? "dist/daemon";
  const FORBIDDEN = [
    /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
    /DOROKO_RELEASE_PRIVATE_KEY\s*=\s*[0-9a-f]{32,}/i,
    /sk_live_[0-9a-zA-Z]{20,}/,
    /ghp_[0-9A-Za-z]{30,}/,
  ];
  let checked = 0;
  for (const filename of Object.values(PLATFORMS)) {
    const f = join(dir, filename);
    if (!existsSync(f)) continue;
    const text = readFileSync(f).toString("latin1");
    for (const pat of FORBIDDEN) {
      if (pat.test(text)) throw new Error(`secret scan failed in ${f}: matched ${pat}`);
    }
    checked++;
  }
  if (!checked) throw new Error(`no built binaries found in ${dir} to scan`);
  console.log(`Secret scan clean (${checked} binaries in ${dir})`);
}

if (import.meta.main) {
  const [cmd, ...rest] = Bun.argv.slice(2);
  if (cmd === "keygen") await cmdKeygen(rest);
  else if (cmd === "sign") cmdSign(rest);
  else if (cmd === "verify") cmdVerify(rest);
  else if (cmd === "sbom") cmdSbom(rest);
  else if (cmd === "scan") cmdScan(rest);
  else {
    console.error("usage: bun scripts/release.ts <keygen|sign|verify|sbom|scan>");
    process.exit(1);
  }
}
