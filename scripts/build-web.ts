// Clean build of the dashboard (avoids stale hashed files piling up in dist/web).
//   bun scripts/build-web.ts            for a Doroko server, in dist/web
//   bun scripts/build-web.ts --static   only files, for any web host such as GitHub Pages, in dist/static (web/build.ts)
// Both take from the environment DOROKO_PUBLIC_RELAYS: relays a new browser starts with, when not the usual ones (addresses with spaces between).
// The static one also:
//   DOROKO_RELEASES       the project's releases page ("https://github.com/owner/repo/releases"): where installs and updates get their builds
//   DOROKO_RELEASE_FILE   that release's manifest.sig.json: with it, the site can install Doroko and offer updates
//   DOROKO_SITE           the address the site will have, for the installers
//   DOROKO_UMAMI_URL, DOROKO_UMAMI_WEBSITE   count its use in that Umami (web/usage.ts)
import { copyFileSync, existsSync, rmSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { relayList } from "../shared/meet.ts";
import { siteUrl } from "../shared/setup.ts";
import { umamiAt } from "../shared/usage.ts";

const alone = process.argv.includes("--static");
const outDir = join(resolve(process.env.DOROKO_DIST ?? "./dist"), alone ? "static" : "web");
rmSync(outDir, { recursive: true, force: true });
const env = (name: string) => process.env[name]?.trim() || undefined;
const releases = alone && env("DOROKO_RELEASES") ? siteUrl(env("DOROKO_RELEASES")) : undefined, relays = env("DOROKO_PUBLIC_RELAYS") ? relayList(env("DOROKO_PUBLIC_RELAYS")!.split(/[\s,]+/)) : undefined;
if (alone && env("DOROKO_RELEASES") && !releases) { console.error("DOROKO_RELEASES is not an https:// address"); process.exit(1); }
if (relays === null || relays?.length === 0) { console.error("DOROKO_PUBLIC_RELAYS: at most six addresses like wss://relay.example.com"); process.exit(1); }
const counted = alone && (env("DOROKO_UMAMI_URL") || env("DOROKO_UMAMI_WEBSITE")), umami = counted ? umamiAt(env("DOROKO_UMAMI_URL"), env("DOROKO_UMAMI_WEBSITE")) : undefined;
if (counted && !umami) { console.error("DOROKO_UMAMI_URL must be an https:// address (without /script.js) and DOROKO_UMAMI_WEBSITE the website ID"); process.exit(1); }

// The direct channels' worker (web/rtcworker.ts) is its own bundle: the HTML build does not follow `new Worker(...)`. Its hashed name is
// passed to the dashboard as DOROKO_RTC_WORKER.
const w = Bun.spawnSync([process.execPath, "build", "web/rtcworker.ts", "--outdir", outDir, "--minify", "--target=browser", "--entry-naming", "rtc-worker-[hash].[ext]"], { stdout: "pipe", stderr: "inherit" });
const workerFile = w.exitCode === 0 ? readdirSync(outDir).find(f => /^rtc-worker-[a-z0-9]+\.js$/.test(f)) : undefined;
if (!workerFile) { console.error("could not build the connection worker"); process.exit(1); }
const define = { DOROKO_RTC_WORKER: (alone ? "./" : "/") + workerFile, ...(alone ? { DOROKO_STATIC: true, DOROKO_RELEASES: releases ?? "" } : {}), ...(relays ? { DOROKO_PUBLIC_RELAYS: relays } : {}) };
const p = Bun.spawnSync([process.execPath, "build", "web/index.html", "--outdir", outDir, "--minify", "--splitting", ...Object.entries({ ...define, ...(umami ? { DOROKO_UMAMI: umami } : {}) }) // not in the sample, which reaches nothing
  .flatMap(([k, v]) => ["--define", `${k}=${JSON.stringify(v)}`])], { stdout: "inherit", stderr: "inherit" });
if (p.exitCode !== 0) process.exit(p.exitCode ?? 1);
startWith("doroko-identity");
for (const f of readdirSync(outDir).filter((f) => f.endsWith(".js"))) try { new Bun.Transpiler({ loader: "js" }).scan(readFileSync(join(outDir, f), "utf8")); } // one a browser would refuse only shows when that part is opened
catch (e) { console.error(`${f} is not a valid script:`, e); process.exit(1); }
await sample();
// stable paths for the files manifest.webmanifest points at (the bundler does not rewrite addresses inside a manifest)
for (const f of ["icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png"]) copyFileSync("web/" + f, join(outDir, f));
if (alone) await staticSite();
const files = readdirSync(outDir).filter(f => /\.(html|js|css|png|svg|webmanifest|woff2?)$/.test(f) && !f.startsWith("demo")).sort();
const worker = readFileSync("web/sw.js", "utf8");
const hash = new Bun.CryptoHasher("sha256").update(worker);
for (const file of files) hash.update(file).update(readFileSync(join(outDir, file)));
writeFileSync(join(outDir, "sw.js"), `const version = "doroko-shell-${hash.digest("hex")}";\nconst assets = ${JSON.stringify(files)};\n${worker}`);

/**
 * The page starts web/main.tsx: with this many chunks Bun (1.3.0) can name another one there, which leaves the page empty. So the right one is looked up
 * by words only main.tsx has. It names the others it needs only once it has arrived itself; named in the page, they all come at once. So
 * does the first page (web/landing.tsx), which is small and what somebody new waits for.
 */
function startWith(words: string) {
  const index = join(outDir, "index.html"), html = readFileSync(index, "utf8"), script = /(<script type="module"[^>]*src="\.\/)([^"]+\.js)"/, all = new Set<string>();
  const text = (f: string) => readFileSync(join(outDir, f), "utf8"), mains = readdirSync(outDir).filter((f) => /^index-[a-z0-9]+\.js$/.test(f) && text(f).includes(words)), main = mains[0];
  if (mains.length !== 1 || !main || !script.test(html)) { console.error("cannot tell which script starts the app:", mains); process.exit(1); }
  for (const todo = [main]; todo.length;) for (const m of text(todo.pop()!).matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)) if (m[1] !== main && !all.has(m[1]!)) { all.add(m[1]!); todo.push(m[1]!); }
  const first = readdirSync(outDir).find((f) => f.endsWith(".js") && f !== main && !all.has(f) && text(f).includes("land-app"));
  if (!first) { console.error("cannot tell which script is the first page"); process.exit(1); }
  all.add(first);
  writeFileSync(index, html.replace(script, (_, before) => `${before}${main}"`).replace("</head>", () => [...all].map((f) => `<link rel="modulepreload" crossorigin href="./${f}">`).join("") + "</head>"));
}

/**
 * The sample of the app on the first page: the same components, where only what talks to devices and to this browser's keys is swapped for made-up
 * data (web/demo). A part of the app that needs something the stand-ins lack stops the build here, so the sample cannot fall behind.
 * One plain script: it runs in a frame without an origin, which may not load modules from a static host. So parts the app fetches when they are
 * first used would all be in it, and a browser keeps nothing for such a frame: every visit loads it again. What the sample never shows stays out.
 */
async function sample() {
  const { DEMO_RULES } = await import("../server/csp.ts"), stand = new Set(["live", "accountkey", "chats-cache", "rtcrpc"]), absent = /\/(patchedit|CodeGuide|pairqr|githubclient|grammars\/(?!javascript|json|highlight)\w+)\.tsx?$|^driver\.js$/, own = resolve("web/demo");
  const built = await Bun.build({
    entrypoints: ["web/demo/main.tsx"], outdir: outDir, naming: "demo-[hash].[ext]", target: "browser", format: "iife", minify: true,
    define: Object.fromEntries(Object.entries(define).map(([k, v]) => [k, JSON.stringify(v)])),
    plugins: [{ name: "stand-ins", setup(b) { b.onResolve({ filter: absent }, (a) => a.kind === "dynamic-import" ? { path: join(own, "absent.ts") } : undefined); b.onResolve({ filter: /^\.\.?\/.*\.ts$/ }, (a) => {
      const to = resolve(dirname(a.importer), a.path), name = basename(to, ".ts");
      return dirname(to) === resolve("web") && stand.has(name) ? { path: join(own, name + ".ts") } : undefined;
    }); } }],
  }).catch((e: unknown) => { console.error("the sample on the first page (web/demo) no longer fits the app:\n", e); process.exit(1); });
  const style = readdirSync(outDir).filter((f) => /^index-[a-z0-9]+\.css$/.test(f)), script = built.outputs.filter((o) => o.kind === "entry-point");
  if (!built.success || style.length !== 1 || script.length !== 1) { console.error("could not build the sample on the first page", ...built.logs); process.exit(1); }
  writeFileSync(join(outDir, "demo.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${DEMO_RULES}"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"><meta name="robots" content="noindex"><meta name="color-scheme" content="dark light"><title>Doroko, a sample</title><link rel="stylesheet" href="./${style[0]}"></head><body class="demo"><div id="app"></div><script src="./${basename(script[0]!.path)}"></script></body></html>\n`);
}

/** What the server does for its own copy of the app has to be in the files here: the page's rules, the widgets' page and the installers. */
async function staticSite() {
  const { APP_CSP } = await import("../server/csp.ts"), { FRAME_FILES } = await import("../server/widgetframe.ts");
  const index = join(outDir, "index.html"), html = readFileSync(index, "utf8"), charset = /<meta charset="?utf-8"?\s*\/?>/i;
  if (!charset.test(html) || /(?:src|href)="\//.test(html)) { console.error("index.html is not what this build expects"); process.exit(1); }
  const rules = umami ? APP_CSP.replace("connect-src 'self'", `connect-src 'self' ${umami.url}/api/send`) : APP_CSP;
  if (umami && rules === APP_CSP) { console.error("server/csp.ts is not what this build expects"); process.exit(1); }
  writeFileSync(index, html.replace(charset, (m) => `${m}<meta http-equiv="Content-Security-Policy" content="${rules}"><meta name="referrer" content="no-referrer">`));
  for (const [name, text] of Object.entries(FRAME_FILES)) writeFileSync(join(outDir, name), text);
  writeFileSync(join(outDir, ".nojekyll"), "");

  const file = env("DOROKO_RELEASE_FILE"), site = env("DOROKO_SITE") ? siteUrl(env("DOROKO_SITE")) : undefined;
  if (!file || !existsSync(file)) return console.log("no signed release given: this site cannot install Doroko or offer updates");
  if (!releases || !site) { console.error("DOROKO_RELEASE_FILE also needs DOROKO_RELEASES and DOROKO_SITE (the address the site will have)"); process.exit(1); }
  const { trustedReleaseKeys, verifySignedRelease } = await import("../shared/release.ts"), { installScripts } = await import("../server/installers.ts");
  const signed = JSON.parse(readFileSync(file, "utf8")), keys = trustedReleaseKeys();
  let m;
  try { m = verifySignedRelease(signed, { keys }); }
  catch (e) { return console.log(`::warning::left out installs and updates: ${(e as Error).message}`); } // an expired release would only be refused
  writeFileSync(join(outDir, "release.sig.json"), JSON.stringify(signed) + "\n");
  const scripts = await installScripts({ site, download: `${releases}/download/v${m.version}/doroko-daemon-`, exe: true, keys, hashes: new Map(Object.entries(m.platforms).map(([k, a]) => [k, a.sha256])), ...(relays ? { relays } : {}) });
  for (const [name, text] of Object.entries(scripts)) if (text) writeFileSync(join(outDir, name), text);
  console.log(`installs and updates: v${m.version}, from ${releases}`);
}
