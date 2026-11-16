// Cross-compiles the daemon for every supported platform (works from any host OS).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const TARGETS = [
  ["windows-x64", "bun-windows-x64", "doroko-daemon-windows-x64.exe"],
  ["linux-x64", "bun-linux-x64", "doroko-daemon-linux-x64"],
  ["linux-arm64", "bun-linux-arm64", "doroko-daemon-linux-arm64"],
  ["darwin-x64", "bun-darwin-x64", "doroko-daemon-darwin-x64"],
  ["darwin-arm64", "bun-darwin-arm64", "doroko-daemon-darwin-arm64"],
] as const;

/** Mark a Windows exe as a GUI-subsystem app (no console window). Equivalent to
 *  --windows-hide-console, which Bun only allows when the *build host* is Windows. */
export function patchWindowsGui(path: string) {
  const buf = readFileSync(path);
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error("not a PE file");
  const off = pe + 24 + 68; // optional header + Subsystem (same offset for PE32 and PE32+)
  buf.writeUInt16LE(2, off); // 3 = console, 2 = windows GUI
  writeFileSync(path, buf);
}

if (import.meta.main) {
  mkdirSync("dist/daemon", { recursive: true });
  let failed = 0;
  for (const [name, target, out] of TARGETS) {
    const win = name.startsWith("windows");
    const hostWin = process.platform === "win32";
    const p = Bun.spawnSync(
      ["bun", "build", "daemon/main.ts", "--compile", "--minify", `--target=${target}`,
        ...(win && hostWin ? ["--windows-hide-console"] : []), "--outfile", `dist/daemon/${out}`],
      { stdout: "inherit", stderr: "inherit" });
    let ok = p.exitCode === 0;
    if (ok && win && !hostWin) {
      try { patchWindowsGui(`dist/daemon/${out}`); } catch (e) { console.error(e); ok = false; }
    }
    console.log(ok ? `ok   ${name}` : `FAIL ${name}`);
    if (!ok) failed++;
  }
  process.exit(failed ? 1 : 0);
}
