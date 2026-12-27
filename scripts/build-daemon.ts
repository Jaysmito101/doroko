// Reproducible, hardened cross-compilation for every supported daemon platform,
// plus automatic Ed25519 signing during on-server deploys when DOROKO_RELEASE_PRIVATE_KEY is configured.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { defaultDaemonDir, packDaemonDir, resolveBuildSigningConfig, scanDaemonDir, signDaemonDir, verifyDaemonDir } from "./release.ts";

const TARGETS = [
  ["windows-x64", "bun-windows-x64", "doroko-daemon-windows-x64.exe"],
  ["linux-x64", "bun-linux-x64", "doroko-daemon-linux-x64"],
  ["linux-arm64", "bun-linux-arm64", "doroko-daemon-linux-arm64"],
  ["linux-x64-musl", "bun-linux-x64-musl", "doroko-daemon-linux-x64-musl"],     // Alpine and other musl systems
  ["linux-arm64-musl", "bun-linux-arm64-musl", "doroko-daemon-linux-arm64-musl"],
  ["darwin-x64", "bun-darwin-x64", "doroko-daemon-darwin-x64"],
  ["darwin-arm64", "bun-darwin-arm64", "doroko-daemon-darwin-arm64"],
] as const;

if (import.meta.main) {
  const [major = 0, minor = 0, patch = 0] = Bun.version.split(".").map(Number);
  if (major < 1 || (major === 1 && (minor < 3 || (minor === 3 && patch < 5)))) {
    console.error(`Bun 1.3.5 or newer is required to build the daemon (found ${Bun.version}); remote shells use Bun's PTY support.`);
    process.exit(1);
  }

  const outDir = defaultDaemonDir();
  mkdirSync(outDir, { recursive: true });
  const env = { ...process.env, SOURCE_DATE_EPOCH: "0", TZ: "UTC" };
  const signing = resolveBuildSigningConfig();
  const effectivePubkeysEnv = signing ? JSON.stringify(signing.pubKeys) : process.env.DOROKO_RELEASE_PUBKEYS;
  const pubDefine = effectivePubkeysEnv
    ? ["--define", `process.env.DOROKO_RELEASE_PUBKEYS=${JSON.stringify(effectivePubkeysEnv)}`]
    : [];

  let failed = 0;
  for (const [name, target, out] of TARGETS) {
    const p = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "daemon/main.ts",
        "--compile",
        "--minify",
        "--bytecode",
        "--sourcemap=none",
        ...pubDefine,
        ...(name.endsWith("-musl") ? ["--define", `process.env.DOROKO_LIBC=${JSON.stringify("musl")}`] : []), // the program knows which flavour it is (updates fetch the matching build)
        `--target=${target}`,
        "--outfile",
        join(outDir, out),
      ],
      { env, stdout: "inherit", stderr: "inherit" },
    );
    const ok = p.exitCode === 0;
    console.log(ok ? `ok   ${name}` : `FAIL ${name}`);
    if (!ok) failed++;
  }
  if (failed) process.exit(1);

  if (signing) {
    const checked = scanDaemonDir(outDir, signing.secretHex);
    const signed = signDaemonDir({ dir: outDir, keyId: signing.keyId, secretHex: signing.secretHex, keys: signing.pubKeys });
    verifyDaemonDir(outDir, signing.pubKeys);
    console.log(`ok   signed manifest.sig.json (v${signed.manifest.version}, seq ${signed.manifest.releaseSeq}, key ${signed.keyId}, ${checked} binaries clean)`);
  } else {
    console.log("note: DOROKO_RELEASE_PRIVATE_KEY is not set — daemon binaries built unsigned (set it in production env to sign manifest.sig.json)");
  }
  const { from, to } = packDaemonDir(outDir), mb = (n: number) => (n / 1048576).toFixed(0);
  console.log(`ok   packed ${mb(from)} MB into ${mb(to)} MB`);
}
