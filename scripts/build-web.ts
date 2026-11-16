// Clean build of the dashboard (avoids stale hashed files piling up in dist/web).
import { rmSync } from "node:fs";
rmSync("dist/web", { recursive: true, force: true });
const p = Bun.spawnSync([process.execPath, "build", "web/index.html", "--outdir", "dist/web", "--minify"], { stdout: "inherit", stderr: "inherit" });
import { copyFileSync } from "node:fs";
if (p.exitCode === 0) copyFileSync("web/icon.svg", "dist/web/icon.svg"); // stable path for manifest.webmanifest
process.exit(p.exitCode ?? 1);
