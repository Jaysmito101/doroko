// Clean build of the dashboard (avoids stale hashed files piling up in dist/web).
import { copyFileSync, rmSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const outDir = join(resolve(process.env.DOROKO_DIST ?? "./dist"), "web");
rmSync(outDir, { recursive: true, force: true });
// The direct channels' worker (web/rtcworker.ts) is its own bundle: the HTML build does not follow `new Worker(...)`. Its hashed name is
// passed to the dashboard as DOROKO_RTC_WORKER.
const w = Bun.spawnSync([process.execPath, "build", "web/rtcworker.ts", "--outdir", outDir, "--minify", "--target=browser", "--entry-naming", "rtc-worker-[hash].[ext]"], { stdout: "pipe", stderr: "inherit" });
const workerFile = w.exitCode === 0 ? readdirSync(outDir).find(f => /^rtc-worker-[a-z0-9]+\.js$/.test(f)) : undefined;
if (!workerFile) { console.error("could not build the connection worker"); process.exit(1); }
const p = Bun.spawnSync([process.execPath, "build", "web/index.html", "--outdir", outDir, "--minify", "--splitting", "--define", `DOROKO_RTC_WORKER=${JSON.stringify("/" + workerFile)}`], { stdout: "inherit", stderr: "inherit" });
// stable paths for the files manifest.webmanifest points at (the bundler does not rewrite addresses inside a manifest)
if (p.exitCode === 0) for (const f of ["icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png"]) copyFileSync("web/" + f, join(outDir, f));
if (p.exitCode === 0) {
  const files = readdirSync(outDir).filter(f => /\.(html|js|css|png|svg|webmanifest|woff2?)$/.test(f)).sort();
  const worker = readFileSync("web/sw.js", "utf8");
  const hash = new Bun.CryptoHasher("sha256").update(worker);
  for (const file of files) hash.update(file).update(readFileSync(join(outDir, file)));
  writeFileSync(join(outDir, "sw.js"), `const version = "doroko-shell-${hash.digest("hex")}";\nconst assets = ${JSON.stringify(files.map(f => "/" + f))};\n${worker}`);
}
process.exit(p.exitCode ?? 1);
