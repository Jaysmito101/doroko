// Clean build of the dashboard (avoids stale hashed files piling up in dist/web).
import { rmSync } from "node:fs";
rmSync("dist/web", { recursive: true, force: true });
const p = Bun.spawnSync([process.execPath, "build", "web/index.html", "--outdir", "dist/web", "--minify", "--splitting"], { stdout: "inherit", stderr: "inherit" });
import { copyFileSync } from "node:fs";
// stable paths for the files manifest.webmanifest points at (the bundler does not rewrite addresses inside a manifest)
if (p.exitCode === 0) for (const f of ["icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png"]) copyFileSync("web/" + f, "dist/web/" + f);
process.exit(p.exitCode ?? 1);
