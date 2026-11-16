// Cross-compiles the daemon for every supported platform (works from any host OS).
import { mkdirSync } from "node:fs";
const TARGETS = [
  ["windows-x64", "bun-windows-x64", "doroko-daemon-windows-x64.exe", ["--windows-hide-console"]],
  ["linux-x64", "bun-linux-x64", "doroko-daemon-linux-x64", []],
  ["linux-arm64", "bun-linux-arm64", "doroko-daemon-linux-arm64", []],
  ["darwin-x64", "bun-darwin-x64", "doroko-daemon-darwin-x64", []],
  ["darwin-arm64", "bun-darwin-arm64", "doroko-daemon-darwin-arm64", []],
] as const;
mkdirSync("dist/daemon", { recursive: true });
let failed = 0;
for (const [name, target, out, extra] of TARGETS) {
  const p = Bun.spawnSync(["bun", "build", "daemon/main.ts", "--compile", "--minify", `--target=${target}`, ...extra,
    "--outfile", `dist/daemon/${out}`], { stdout: "inherit", stderr: "inherit" });
  console.log(p.exitCode === 0 ? `ok   ${name}` : `FAIL ${name}`);
  if (p.exitCode !== 0) failed++;
}
process.exit(failed ? 1 : 0);
