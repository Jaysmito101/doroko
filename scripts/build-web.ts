// Clean build of the dashboard (avoids stale hashed files piling up in dist/web).
import { copyFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const outDir = join(resolve(process.env.DOROKO_DIST ?? "./dist"), "web");
rmSync(outDir, { recursive: true, force: true });
const p = Bun.spawnSync([process.execPath, "build", "web/index.html", "--outdir", outDir, "--minify", "--splitting"], { stdout: "inherit", stderr: "inherit" });
// stable paths for the files manifest.webmanifest points at (the bundler does not rewrite addresses inside a manifest)
if (p.exitCode === 0) for (const f of ["icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png"]) copyFileSync("web/" + f, join(outDir, f));
process.exit(p.exitCode ?? 1);
