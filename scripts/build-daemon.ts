// Reproducible, hardened cross-compilation for every supported daemon platform.
import { mkdirSync } from "node:fs";

const TARGETS = [
  ["windows-x64", "bun-windows-x64", "doroko-daemon-windows-x64.exe"],
  ["linux-x64", "bun-linux-x64", "doroko-daemon-linux-x64"],
  ["linux-arm64", "bun-linux-arm64", "doroko-daemon-linux-arm64"],
  ["darwin-x64", "bun-darwin-x64", "doroko-daemon-darwin-x64"],
  ["darwin-arm64", "bun-darwin-arm64", "doroko-daemon-darwin-arm64"],
] as const;

if (import.meta.main) {
  const [major = 0, minor = 0, patch = 0] = Bun.version.split(".").map(Number);
  if (major < 1 || (major === 1 && (minor < 3 || (minor === 3 && patch < 5)))) {
    console.error(`Bun 1.3.5 or newer is required to build the daemon (found ${Bun.version}); remote shells use Bun's PTY support.`);
    process.exit(1);
  }
  mkdirSync("dist/daemon", { recursive: true });
  const env = { ...process.env, SOURCE_DATE_EPOCH: "0", TZ: "UTC" };
  const pubDefine = process.env.DOROKO_RELEASE_PUBKEYS
    ? ["--define", `process.env.DOROKO_RELEASE_PUBKEYS=${JSON.stringify(process.env.DOROKO_RELEASE_PUBKEYS)}`]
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
        `--target=${target}`,
        "--outfile",
        `dist/daemon/${out}`,
      ],
      { env, stdout: "inherit", stderr: "inherit" },
    );
    const ok = p.exitCode === 0;
    console.log(ok ? `ok   ${name}` : `FAIL ${name}`);
    if (!ok) failed++;
  }
  process.exit(failed ? 1 : 0);
}
