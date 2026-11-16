// Cross-compiles the daemon for every supported platform (works from any host OS).
import { mkdirSync } from "node:fs";

const TARGETS = [
  ["windows-x64", "bun-windows-x64", "doroko-daemon-windows-x64.exe"],
  ["linux-x64", "bun-linux-x64", "doroko-daemon-linux-x64"],
  ["linux-arm64", "bun-linux-arm64", "doroko-daemon-linux-arm64"],
  ["darwin-x64", "bun-darwin-x64", "doroko-daemon-darwin-x64"],
  ["darwin-arm64", "bun-darwin-arm64", "doroko-daemon-darwin-arm64"],
] as const;

// The Windows build keeps the normal *console* subsystem so `doroko status` / `doroko logs` can print to the terminal.
// The background daemon is launched hidden by the installer's launcher (see scripts/install.ps1), so no window appears.
if (import.meta.main) {
  mkdirSync("dist/daemon", { recursive: true });
  let failed = 0;
  for (const [name, target, out] of TARGETS) {
    const p = Bun.spawnSync(
      ["bun", "build", "daemon/main.ts", "--compile", "--minify", `--target=${target}`, "--outfile", `dist/daemon/${out}`],
      { stdout: "inherit", stderr: "inherit" });
    const ok = p.exitCode === 0;
    console.log(ok ? `ok   ${name}` : `FAIL ${name}`);
    if (!ok) failed++;
  }
  process.exit(failed ? 1 : 0);
}
