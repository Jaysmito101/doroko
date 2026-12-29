import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hasBuild, packBuild, readBuild } from "../server/builds.ts";
import { DAEMON_VERSION, PROTOCOL_VERSION } from "../shared/version.ts";
import {
  keyFingerprint, parsePublicKeys, signManifest, trustedReleaseKeys, verifySignedRelease,
  type ReleaseAsset, type ReleaseManifest, type ReleasePublicKey, type SignedRelease,
} from "../shared/release.ts";

/**
 * Release signing, verification, CycloneDX SBOM generation, and secret-scan CLI.
 * Private keys are read ONLY from `DOROKO_RELEASE_PRIVATE_KEY`, never written to the repo or baked into binaries.
 *
 * Commands:
 *   bun scripts/release.ts keygen [--id doroko-prod-1]
 *   bun scripts/release.ts sign [--dir dist/daemon] [--seq <n>] [--days 90] [--key-id doroko-prod-1]
 *   bun scripts/release.ts verify [--dir dist/daemon]
 *   bun scripts/release.ts sbom [--out dist/sbom.cdx.json]
 *   bun scripts/release.ts scan [--dir dist/daemon]
 */

export const PLATFORMS: Record<string, string> = {
  "windows-x64": "doroko-daemon-windows-x64.exe",
  "linux-x64": "doroko-daemon-linux-x64",
  "linux-arm64": "doroko-daemon-linux-arm64",
  "linux-x64-musl": "doroko-daemon-linux-x64-musl",
  "linux-arm64-musl": "doroko-daemon-linux-arm64-musl",
  "darwin-x64": "doroko-daemon-darwin-x64",
  "darwin-arm64": "doroko-daemon-darwin-arm64",
};

const HEX64 = /^[0-9a-f]{64}$/;

const argAfter = (args: string[], flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

export const defaultDaemonDir = (env: Record<string, string | undefined> = process.env): string =>
  join(resolve(env.DOROKO_DIST ?? "./dist"), "daemon");

/** Derive the compressed 32-byte Ed25519 public key hex from a 32-byte private key hex string. */
export function derivePublicKeyHex(secretHex: string): string {
  const clean = secretHex.trim().toLowerCase();
  if (!HEX64.test(clean)) throw new Error("DOROKO_RELEASE_PRIVATE_KEY must be 32-byte hex (64 hex chars)");
  const sk = Uint8Array.from(clean.match(/.{2}/g)!, (h) => parseInt(h, 16));
  return Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
}

export type BuildSigningConfig = { secretHex: string; keyId: string; pubKeys: ReleasePublicKey[] };

/**
 * Resolve build-time signing credentials and public keyring from environment variables.
 * When `DOROKO_RELEASE_PRIVATE_KEY` is set without `DOROKO_RELEASE_PUBKEYS`, embeds the derived public key only.
 */
export function resolveBuildSigningConfig(env: Record<string, string | undefined> = process.env): BuildSigningConfig | null {
  const secretHex = env.DOROKO_RELEASE_PRIVATE_KEY?.trim().toLowerCase() ?? "";
  if (!secretHex) return null;
  const pubHex = derivePublicKeyHex(secretHex);

  if (env.DOROKO_RELEASE_PUBKEYS) {
    try {
      const parsed = parsePublicKeys(JSON.parse(env.DOROKO_RELEASE_PUBKEYS));
      if (parsed.length) {
        const keyId = env.DOROKO_RELEASE_KEY_ID?.trim() || parsed.find((k) => k.pubHex === pubHex)?.id || parsed[0]!.id;
        const pubKeys = parsed.some((k) => k.id === keyId) ? parsed : [...parsed, { id: keyId, pubHex }];
        return { secretHex, keyId, pubKeys };
      }
    } catch { /* fall through to single derived key below */ }
  }

  const keyId = env.DOROKO_RELEASE_KEY_ID?.trim() || "doroko-prod-1";
  return { secretHex, keyId, pubKeys: [{ id: keyId, pubHex }] };
}

function seqStatePath(env: Record<string, string | undefined>): string | null {
  if (env.DOROKO_DATA) return join(resolve(env.DOROKO_DATA), "release-seq");
  return existsSync("data") ? join(resolve("data"), "release-seq") : null;
}

/**
 * Compute a strictly monotonic positive release sequence number.
 * Uses `DOROKO_RELEASE_SEQ` when given, otherwise advances past prior manifests / persisted `DOROKO_DATA/release-seq` and epoch seconds.
 */
export function nextReleaseSeq(dir: string, env: Record<string, string | undefined> = process.env): number {
  if (env.DOROKO_RELEASE_SEQ !== undefined && env.DOROKO_RELEASE_SEQ.trim() !== "") {
    const explicit = Number(env.DOROKO_RELEASE_SEQ);
    if (!Number.isSafeInteger(explicit) || explicit < 1) throw new Error("DOROKO_RELEASE_SEQ must be a positive integer");
    return explicit;
  }
  let prev = 0;
  try {
    const sig = JSON.parse(readFileSync(join(dir, "manifest.sig.json"), "utf8")) as Partial<SignedRelease>;
    const s = sig.manifest?.releaseSeq;
    if (typeof s === "number" && Number.isSafeInteger(s) && s > prev) prev = s;
  } catch {}
  const sp = seqStatePath(env);
  if (sp) {
    try {
      const s = Number(readFileSync(sp, "utf8").trim());
      if (Number.isSafeInteger(s) && s > prev) prev = s;
    } catch {}
  }
  return Math.max(Math.floor(Date.now() / 1000), prev + 1);
}

/** Sign every daemon binary in `dir` and write `manifest.json` + `manifest.sig.json`. */
export function signDaemonDir(opts: {
  dir?: string;
  seq?: number;
  days?: number;
  keyId?: string;
  secretHex?: string;
  keys?: ReleasePublicKey[];
  env?: Record<string, string | undefined>;
} = {}): SignedRelease {
  const env = opts.env ?? process.env;
  const dir = opts.dir ?? defaultDaemonDir(env);
  const cfg = opts.secretHex ? null : resolveBuildSigningConfig(env);
  const secretHex = (opts.secretHex ?? cfg?.secretHex ?? "").trim().toLowerCase();
  if (!secretHex) throw new Error("DOROKO_RELEASE_PRIVATE_KEY is not set");
  const keyId = opts.keyId ?? cfg?.keyId ?? env.DOROKO_RELEASE_KEY_ID?.trim() ?? "doroko-prod-1";
  const keys = opts.keys ?? cfg?.pubKeys ?? trustedReleaseKeys();
  const seq = opts.seq ?? nextReleaseSeq(dir, env);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("releaseSeq (--seq) must be a positive integer");
  const days = opts.days ?? 90;

  const platforms: Record<string, ReleaseAsset> = {};
  for (const [plat, filename] of Object.entries(PLATFORMS)) {
    if (!hasBuild(dir, filename)) continue;
    const buf = readBuild(dir, filename);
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
    keys,
  };

  const signed = signManifest(manifest, keyId, secretHex);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(dir, "manifest.sig.json"), JSON.stringify(signed, null, 2) + "\n");

  const sp = seqStatePath(env);
  if (sp) {
    try {
      mkdirSync(join(sp, ".."), { recursive: true });
      writeFileSync(sp + ".tmp", `${seq}\n`);
      renameSync(sp + ".tmp", sp);
    } catch {}
  }
  return signed;
}

/** Verify `manifest.sig.json` signature, expiry, and SHA-256 + byte size of each binary in `dir`. */
export function verifyDaemonDir(dir = defaultDaemonDir(), keys?: ReleasePublicKey[]): { manifest: ReleaseManifest; keyId: string } {
  const raw = JSON.parse(readFileSync(join(dir, "manifest.sig.json"), "utf8")) as SignedRelease;
  const effectiveKeys = keys ?? (raw.manifest?.keys?.length ? raw.manifest.keys : trustedReleaseKeys());
  const m = verifySignedRelease(raw, { keys: effectiveKeys });
  for (const [plat, asset] of Object.entries(m.platforms)) {
    if (!hasBuild(dir, PLATFORMS[plat]!)) throw new Error(`missing asset ${join(dir, PLATFORMS[plat]!)}`);
    const buf = readBuild(dir, PLATFORMS[plat]!);
    if (buf.length !== asset.size) throw new Error(`size mismatch for ${plat}: expected ${asset.size}, got ${buf.length}`);
    const got = createHash("sha256").update(buf).digest("hex");
    if (got !== asset.sha256) throw new Error(`sha256 mismatch for ${plat}`);
  }
  return { manifest: m, keyId: raw.keyId };
}

/** Pack every fresh build in `dir` (server/builds.ts). */
export function packDaemonDir(dir = defaultDaemonDir()): { from: number; to: number } {
  const all = { from: 0, to: 0 };
  for (const f of Object.values(PLATFORMS)) if (existsSync(join(dir, f))) { const x = packBuild(dir, f); all.from += x.from; all.to += x.to; }
  return all;
}

/** Scan compiled daemon binaries for accidentally bundled private keys or tokens. */
export function scanDaemonDir(dir = defaultDaemonDir(), forbiddenSecretHex?: string): number {
  const FORBIDDEN = [
    /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
    /DOROKO_RELEASE_PRIVATE_KEY\s*=\s*[0-9a-f]{32,}/i,
    /sk_live_[0-9a-zA-Z]{20,}/,
    /ghp_[0-9A-Za-z]{30,}/,
  ];
  const secretNeedle = forbiddenSecretHex?.trim().toLowerCase();
  let checked = 0;
  for (const filename of Object.values(PLATFORMS)) {
    const f = join(dir, filename);
    if (!hasBuild(dir, filename)) continue;
    const text = readBuild(dir, filename).toString("latin1");
    for (const pat of FORBIDDEN) {
      if (pat.test(text)) throw new Error(`secret scan failed in ${f}: matched ${pat}`);
    }
    if (secretNeedle && HEX64.test(secretNeedle) && text.toLowerCase().includes(secretNeedle)) {
      throw new Error(`secret scan failed in ${f}: signing private key leaked into compiled binary`);
    }
    checked++;
  }
  if (!checked) throw new Error(`no built binaries found in ${dir} to scan`);
  return checked;
}

async function cmdKeygen(args: string[]) {
  const id = argAfter(args, "--id") ?? "doroko-prod-1";
  const sk = ed25519.utils.randomSecretKey();
  const pk = ed25519.getPublicKey(sk);
  const secHex = Buffer.from(sk).toString("hex");
  const pubHex = Buffer.from(pk).toString("hex");
  const fp = await keyFingerprint(pubHex);
  console.log(JSON.stringify({ keyId: id, pubHex, sha256Fingerprint: fp }, null, 2));
  console.error("\nStore this private key in Frontrunner / CI secrets (mark secret, NEVER commit it):");
  console.error(`DOROKO_RELEASE_PRIVATE_KEY=${secHex}`);
  console.error(`# Optional (for multi-key rotation or CI workflows):`);
  console.error(`DOROKO_RELEASE_PUBKEYS=${JSON.stringify([{ id, pubHex }])}`);
}

function cmdSign(args: string[]) {
  const dir = argAfter(args, "--dir") ?? defaultDaemonDir();
  const seqArg = argAfter(args, "--seq");
  const days = Number(argAfter(args, "--days") ?? 90);
  const keyId = argAfter(args, "--key-id");
  const signed = signDaemonDir({
    dir,
    ...(seqArg !== undefined ? { seq: Number(seqArg) } : {}),
    days,
    ...(keyId ? { keyId } : {}),
  });
  console.log(`Signed release v${signed.manifest.version} (seq ${signed.manifest.releaseSeq}) in ${dir} with key "${signed.keyId}"`);
}

function cmdVerify(args: string[]) {
  const dir = argAfter(args, "--dir") ?? defaultDaemonDir();
  const cfg = resolveBuildSigningConfig();
  // the keys the builds were given, when they are known: the manifest's own word proves nothing
  const { manifest, keyId } = verifyDaemonDir(dir, cfg?.pubKeys ?? (process.env.DOROKO_RELEASE_PUBKEYS ? trustedReleaseKeys() : undefined));
  console.log(`Verified signed release v${manifest.version} (seq ${manifest.releaseSeq}, key ${keyId}, ${Object.keys(manifest.platforms).length} binaries)`);
}

function cmdSbom(args: string[]) {
  const out = argAfter(args, "--out") ?? join(resolve(process.env.DOROKO_DIST ?? "./dist"), "sbom.cdx.json");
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
  const dir = argAfter(args, "--dir") ?? defaultDaemonDir();
  const checked = scanDaemonDir(dir, process.env.DOROKO_RELEASE_PRIVATE_KEY);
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
