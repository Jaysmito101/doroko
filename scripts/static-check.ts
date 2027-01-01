// The web app without a server, in a real browser: the static build (build:web --static) on a plain file host under a folder, as on GitHub Pages,
// two relays of our own (nothing here contacts a public one) and two real devices that were never told of a server. An account is made, both
// devices are added by their one-time codes and used, the page starts again without its host, and the account is recovered in another browser, and
// in one that opens the copy a device serves itself (`doroko web`) while the host is down.
// A compiled older daemon installs the release the site offers. And with a Doroko server: a device that does not use it is added and listed all
// the same, joins it, and leaves it. And a device that is removed while another one is off and a browser is closed: both must find the rest
// again, though the removed one is the first they meet. Optional like ui-check.ts: without a browser it exits 0.
//   bun scripts/static-check.ts [site | server | away]     (one part; they can run side by side)
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { findBrowser, launch } from "../daemon/browsercdp.ts";
import { pack, PACK } from "../daemon/localsite.ts";
import { buildName, platformKey } from "../shared/platform.ts";
import { signManifest } from "../shared/release.ts";
import { DAEMON_VERSION, PROTOCOL_VERSION } from "../shared/version.ts";
import { Client, newKey } from "../vscode/client.ts";
import { testRelay } from "./test-relay.ts";

if (!process.argv[2]) { // all parts, one after the other
  for (const half of ["site", "server", "away"]) { console.log("---", half); if (await Bun.spawn([process.execPath, import.meta.path, half], { stdout: "inherit", stderr: "inherit" }).exited) process.exitCode = 1; }
  process.exit();
}
const withServer = process.argv[2] === "server", away = process.argv[2] === "away";
const root = join(import.meta.dir, ".."), exe = findBrowser();
if (!exe) { console.log("static-check skipped: no Chrome/Edge/Chromium found (set DOROKO_BROWSER_PATH)"); process.exit(0); }
const tmp = mkdtempSync(join(tmpdir(), "doroko-static-")), at = () => `[${Math.round(performance.now() / 1000)}s]`;
let passed = 0, failed = 0;
const ok = (c: unknown, name: string, detail: unknown = "") => { if (c) { passed++; console.log("PASS", at(), name); } else { failed++; console.log("FAIL", at(), name, typeof detail === "string" ? detail.replace(/\s+/g, " ").slice(0, 900) : detail); } return !!c; };
for (const k of ["DOROKO_BRIDGE_URL", "DOROKO_BRIDGE_TOKEN", "DOROKO_ACCOUNT", "DOROKO_RELEASES", "DOROKO_RELEASE_FILE", "DOROKO_SITE"]) delete process.env[k];
process.env.DOROKO_TASK = "DorokoStaticNoSuchTask"; process.env.DOROKO_ALLOW_UNSIGNED_DAEMONS = "1";
/** Stands in for an Umami on another address, to see what the static version tells it. */
const counted: { payload: Record<string, unknown>; cookie: string | null }[] = [], WEBSITE = "00000000-0000-4000-8000-000000000000";
const umami = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 120, async fetch(r) {
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
  if (r.method === "POST") counted.push({ payload: ((await r.json()) as any).payload, cookie: r.headers.get("cookie") });
  return Response.json({ cache: "x" }, { headers });
} });
const one = testRelay(), two = testRelay(), procs: Bun.Subprocess[] = [], relays = [one.url, two.url];

const PORT = 11000 + Math.floor(Math.random() * 800) + (withServer ? 1000 : away ? 2000 : 0), HOME = `http://localhost:${PORT}/${withServer ? "" : "doroko/"}`, plat = platformKey(process.platform, process.arch)!;
/** A signed release of this version, and the version before it, whose keys are this run's own. */
const relSk = ed25519.utils.randomSecretKey(), keys = JSON.stringify([{ id: "check-key", pubHex: Buffer.from(ed25519.getPublicKey(relSk)).toString("hex") }]);
const newExe = join(tmp, buildName(plat)), oldExe = join(tmp, "old-" + buildName(plat));
if (!withServer && !away) {
  const compile = (out: string, version?: string) => Bun.spawn([process.execPath, "build", "daemon/main.ts", "--compile", "--minify", "--outfile", out, "--define", `process.env.DOROKO_RELEASE_PUBKEYS=${JSON.stringify(keys)}`, ...(version ? ["--define", `process.env.DOROKO_BUILD_VERSION=${JSON.stringify(version)}`] : [])], { cwd: root, stdout: "ignore", stderr: "inherit" }).exited;
  if (await compile(newExe) || await compile(oldExe, "0.5.1")) throw new Error("could not build the daemons");
  const buf = readFileSync(newExe), sha256 = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
  writeFileSync(join(tmp, "manifest.sig.json"), JSON.stringify(signManifest({ version: DAEMON_VERSION, protocol: PROTOCOL_VERSION, minDaemonProtocol: PROTOCOL_VERSION, releaseSeq: 2, issuedAt: Date.now(), expiresAt: Date.now() + 3600_000, platforms: { [plat]: { sha256, size: buf.length } } }, "check-key", Buffer.from(relSk).toString("hex"))));
}
const built = Bun.spawnSync([process.execPath, "scripts/build-web.ts", ...(withServer ? [] : ["--static"])], { cwd: root, env: { ...process.env, DOROKO_DIST: tmp, DOROKO_PUBLIC_RELAYS: relays.join(" "),
  ...(withServer ? {} : { DOROKO_SITE: HOME, DOROKO_UMAMI_URL: `http://127.0.0.1:${umami.port}`, DOROKO_UMAMI_WEBSITE: WEBSITE, ...(away ? {} : { DOROKO_RELEASE_PUBKEYS: keys, DOROKO_RELEASES: `http://127.0.0.1:${PORT}/releases`, DOROKO_RELEASE_FILE: join(tmp, "manifest.sig.json") }) }) }, stdout: "pipe", stderr: "inherit" });
if (built.exitCode) { console.log(built.stdout.toString()); process.exit(1); }
if (!withServer) { // what the daemon's build would put into it
  process.env.DOROKO_SITE_PACK = join(tmp, PACK);
  writeFileSync(process.env.DOROKO_SITE_PACK, pack(new Map(readdirSync(join(tmp, "static")).filter((f) => !f.startsWith(".")).map((f) => [f, readFileSync(join(tmp, "static", f))]))));
}
/** A host like GitHub Pages: files, no headers of ours, nothing outside the folder. Releases are elsewhere, and pointed on from there. */
const asked: string[] = [];
writeFileSync(join(tmp, "host.ts"), `Bun.serve({ port: ${PORT}, hostname: "127.0.0.1", async fetch(req) {
  const { pathname } = new URL(req.url);
  if (pathname === "/releases/download/v${DAEMON_VERSION}/${buildName(plat)}") return Response.redirect("http://127.0.0.1:${PORT}/blob", 302);
  if (pathname === "/blob") return new Response(Bun.file(${JSON.stringify(newExe)}));
  if (!pathname.startsWith("/releases/")) process.send!(req.method + " " + pathname);
  const f = Bun.file(${JSON.stringify(join(tmp, "static"))} + (pathname === "/doroko/" ? "/index.html" : pathname.replace("/doroko", "")));
  return pathname.startsWith("/doroko/") && await f.exists() ? new Response(f) : new Response("not found", { status: 404 });
} });`);
const serve = async () => {
  const p = withServer ? Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, env: { ...process.env, DOROKO_DATA: join(tmp, "data"), DOROKO_DIST: tmp, DOROKO_PORT: String(PORT), DOROKO_PUBLIC_URL: HOME.slice(0, -1) }, stdout: "ignore", stderr: "inherit" })
    : Bun.spawn([process.execPath, join(tmp, "host.ts")], { stdout: "ignore", stderr: "inherit", ipc: (m) => { asked.push(String(m)); } });
  for (let i = 0; i < 80; i++) { try { await fetch(HOME); break; } catch { await Bun.sleep(100); } }
  return p;
};
let host: Bun.Subprocess | undefined, viewer: Awaited<ReturnType<typeof launch>> | undefined;

type Box = { dir: string; exe?: string; env: Record<string, string>; log: () => string; run: () => Bun.Subprocess; up?: Bun.Subprocess };
const box = (name: string, old = false): Box => {
  const home = join(tmp, name), env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), XDG_CONFIG_HOME: join(home, ".config") } as Record<string, string>;
  const dir = process.platform === "win32" ? join(home, "AppData", "Local", "Doroko") : process.platform === "darwin" ? join(home, "Library", "Application Support", "Doroko") : join(home, ".config", "doroko");
  mkdirSync(join(home, "proj-" + name), { recursive: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspaces.json"), JSON.stringify([{ id: "ws" + name, name: "proj-" + name, path: join(home, "proj-" + name) }]));
  const b: Box = { dir, env, ...(old ? { exe: join(dir, process.platform === "win32" ? "doroko.exe" : "doroko") } : {}), log: () => { try { return readFileSync(join(dir, "daemon.log"), "utf8"); } catch { return "no log"; } },
    run: () => { const p = Bun.spawn(b.exe ? [b.exe, "run"] : [process.execPath, "--preload", "./scripts/no-lan.ts", "daemon/main.ts", "run"], { cwd: root, env, stdout: "ignore", stderr: "inherit" }); procs.push(p); return b.up = p; } };
  if (b.exe) copyFileSync(oldExe, b.exe);
  boxes.push(b);
  return b;
};
const boxes: Box[] = [];
/** A command on the device, and what it has printed so far. */
const cli = (b: Box, ...args: string[]) => {
  const p = Bun.spawn([...(b.exe ? [b.exe] : [process.execPath, "daemon/main.ts"]), ...args], { cwd: root, env: b.env, stdout: "pipe", stderr: "pipe" }), r = { out: "", p, done: p.exited };
  procs.push(p);
  for (const s of [p.stdout, p.stderr]) void (async () => { const d = new TextDecoder(); for await (const c of s) r.out += d.decode(c); })();
  return r;
};
const wait = async (f: () => unknown, ms = 20_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await f()) return true; } catch {} await Bun.sleep(100); } return false; };
const config = (b: Box) => JSON.parse(readFileSync(join(b.dir, "config.json"), "utf8")) as { deviceId: string; server?: string; app?: string };

type Page = Awaited<ReturnType<typeof tab>>;
async function tab(url = HOME) {
  const cdp = viewer!.cdp, { browserContextId } = await cdp.send<any>("Target.createBrowserContext", {}), { targetId } = await cdp.send<any>("Target.createTarget", { browserContextId, url: "about:blank" });
  const sid = (await cdp.send<any>("Target.attachToTarget", { targetId, flatten: true })).sessionId, errors: string[] = [];
  await cdp.send("Page.enable", {}, sid); await cdp.send("Runtime.enable", {}, sid); await cdp.send("Log.enable", {}, sid);
  const size = (width: number, height: number) => cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 }, sid);
  await size(1280, 800);
  cdp.on((m, p: any, s) => {
    if (s !== sid) return;
    if (m === "Page.javascriptDialogOpening") void cdp.send("Page.handleJavaScriptDialog", { accept: true }, sid);
    if (m === "Runtime.exceptionThrown") errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text);
    if (m === "Log.entryAdded" && p.entry.source === "security") errors.push(p.entry.text);
  });
  const ev = async (expression: string) => { const r = await cdp.send<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sid); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 300)); return r.result?.value; };
  const until = (expr: string, ms = 25_000) => wait(() => ev(expr), ms);
  const text = () => ev("document.body.innerText.slice(0, 2500)").catch(() => "") as Promise<string>;
  const has = (s: string, ms?: number) => until(`document.body.innerText.includes(${JSON.stringify(s)})`, ms);
  const button = (label: string) => `[...document.querySelectorAll('button')].reverse().find((b) => !b.disabled && b.textContent.trim() === ${JSON.stringify(label)})`;
  const press = async (label: string) => { if (!await until(`!!${button(label)}`)) throw new Error(`no button "${label}": ${await text()}`); await ev(`${button(label)}.click()`); };
  const type = async (q: string, v: string) => { if (!await until(`!!document.querySelector(${JSON.stringify(q)})`)) throw new Error(`no field ${q}: ${await text()}`); await ev(`(() => { const i = document.querySelector(${JSON.stringify(q)}); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`); await Bun.sleep(100); };
  const go = (hash: string) => ev(`location.hash = ${JSON.stringify(hash)}`);
  const shot = async (name: string) => { if (!process.env.SHOTS) return; for (const [w, h, s] of [[1280, 800, ""], [390, 844, "-phone"]] as const) { await size(w, h); await Bun.sleep(350); writeFileSync(join(process.env.SHOTS, name + s + ".png"), Buffer.from((await cdp.send<any>("Page.captureScreenshot", {}, sid)).data, "base64")); } await size(1280, 800); };
  const open = async (u: string) => { await cdp.send("Page.navigate", { url: u }, sid); await Bun.sleep(300); };
  await open(url);
  return { ev, until, text, has, press, type, go, shot, errors, open, reload: async () => { await cdp.send("Page.reload", {}, sid); await Bun.sleep(400); await until("!!document.querySelector('.nav')"); } };
}
const list = (p: Page) => p.ev(`[...document.querySelectorAll('.card')].filter((c) => c.querySelector('.device-meta')).map((c, i) => [i + " " + c.querySelector('.card-title .cluster').textContent.trim(), /Online/.test(c.querySelector('.device-meta').textContent)])`).then((x) => Object.fromEntries(x as [string, boolean][]));
/** What both sides do to add a device: the command on it, its code in the browser. */
async function add(p: Page, name: string, b: Box, button?: string) {
  await p.go("#/devices"); await p.press("Add device"); if (button) await p.press(button);
  await p.until("!!document.querySelector('pre.codeblock')");
  if (await p.ev(`!!${`[...document.querySelectorAll('button')].find((x) => x.textContent === 'Has Doroko')`}`)) await p.press("Has Doroko");
  const command = await p.ev("document.querySelector('pre.codeblock').textContent") as string;
  const args = [...command.trim().split(/\s+/).slice(1)];
  await cli(b, ...args, "--prepare").done; // as the installer does; then the daemon runs, here one that sees no local network
  b.run(); await wait(() => /"pid"/.test(readFileSync(join(b.dir, "status.json"), "utf8")));
  const run = cli(b, ...args);
  if (!await wait(() => /([A-Z2-9]{4}-){4}[A-Z2-9]{4}/.test(run.out), 30_000)) throw new Error("no code: " + run.out);
  await p.type("#setup-code", /([A-Z2-9]{4}-){4}[A-Z2-9]{4}/.exec(run.out)![0]);
  if (name === "alpha") await p.shot("static-add");
  await p.ev("document.querySelector('#setup-code').closest('form').requestSubmit()");
  const closed = await p.until("!document.querySelector('#setup-code')", 60_000);
  ok(closed, `${name} is added with its one-time code`, await p.text() + b.log().slice(-600));
  ok(await wait(() => run.out.includes("belongs to your account"), 15_000), "and the command on it says so", run.out);
  return config(b).deviceId;
}

async function site() {
  // ---------- an account of its own ----------
  const p = await tab();
  ok(await p.until("!!document.querySelector('.land h1') && !!document.querySelector('iframe.land-app')"), "somebody new sees what Doroko is first (scripts/landing-check.ts)", await p.text());
  await p.ev("document.querySelector('.land-top .btn-primary').click()");
  ok(await p.has("Create new account") && !(await p.text()).includes("Scan QR code"), "the page opens from its folder and offers an account", await p.text());
  await p.shot("static-login");
  await p.press("Create new account (local)"); await p.until("!!document.querySelector('.recovery-code')");
  const code = await p.ev("document.querySelector('.recovery-code')?.textContent") as string;
  ok(/^([A-Z0-9]{4}-?){8}$/.test(code.replace(/\s/g, "")), "it gives a recovery code", await p.text());
  await p.press("Dismiss").catch(() => p.press("I saved both"));
  ok(await p.until("!!document.querySelector('.nav') && location.hash === '#/'"), "and opens the app", await p.text());
  ok(!one.connections() && !two.connections(), "no relay is contacted before there is a device");
  await p.go("#/devices"); await Bun.sleep(500); await p.shot("static-empty");

  // ---------- devices ----------
  const names = () => counted.map((c) => c.payload.name ?? c.payload.title);
  ok(await wait(() => ["First page", "Open Doroko clicked", "Create account clicked", "Account created", "Devices"].every((n) => names().includes(n)), 10_000), "its use is counted in the Umami it was built with", names());
  const alpha = box("alpha"), bravo = box("bravo");
  const a = await add(p, "alpha", alpha);
  ok(!config(alpha).server && config(alpha).app?.replace(/\/$/, "") === HOME.replace(/\/$/, ""), "it has no server, and knows where its app is", config(alpha));
  ok(await wait(() => names().includes("Device added"), 8_000) && counted.every((c) => !c.cookie && c.payload.website === WEBSITE && Object.keys(c.payload).every((k) => ["website", "hostname", "screen", "language", "url", "title", "name", "data"].includes(k))) && !JSON.stringify(counted).includes(a), "and that says no account, device or name", [names(), counted.at(-1)]);
  await p.go(`#/d/${a}`);
  ok(await p.has("proj-alpha", 40_000), "its page shows its workspaces", await p.text() + alpha.log().slice(-800));
  ok(await p.has("Met through 127.0.0.1", 15_000), "met through a relay", await p.text());
  await p.shot("static-device");
  const b = await add(p, "bravo", bravo);
  await p.go(`#/d/${b}`);
  ok(await p.has("proj-bravo", 40_000), "so does the second one's", await p.text() + bravo.log().slice(-800));
  ok(await wait(() => /\(set up by /.test(alpha.log() + bravo.log()), 45_000), "the two devices find each other", alpha.log().slice(-700) + "\n---\n" + bravo.log().slice(-700));

  await p.reload(); await p.go("#/devices");
  const both = () => list(p).then((l) => Object.values(l).filter(Boolean).length === 2);
  ok(await wait(both, 45_000), "opened again, both are listed as online", await list(p));
  await p.shot("static-devices");
  bravo.up!.kill(); await bravo.up!.exited;
  ok(await wait(async () => Object.values(await list(p)).filter(Boolean).length === 1, 60_000), "one that stops goes offline", await list(p));
  bravo.run();
  ok(await wait(both, 75_000), "and comes back by itself", await list(p));

  // ---------- a code editor on a device ----------
  await p.go(`#/d/${a}`);
  ok(await p.has("doroko vscode"), "the device's page says how to use it in a code editor", await p.text());
  await cli(alpha, "policy", "set", "editor.enabled", "on").done;
  const ek = newKey(), editor = new Client({ dir: alpha.dir, name: "VS Code", key: async () => ek, known: () => undefined, learn() {}, changed() {} });
  editor.start();
  try {
    ok(await wait(() => editor.status.s === "wait") && await p.has((editor.status as { code: string }).code), "an editor that asks is shown with the code it shows itself", [editor.status, await p.text()]);
    await p.ev("[...document.querySelectorAll('.section-title, h2, h3')].find((x) => x.textContent.includes('Code editors'))?.scrollIntoView()");
    await p.shot("static-editor-asks"); await p.press("Approve");
    ok(await wait(() => editor.status.s === "ready") && await p.until("[...document.querySelectorAll('.item')].some((x) => /VS Code/.test(x.textContent) && /Connected/.test(x.textContent)) && !document.body.innerText.includes('wants to use its chats')"), "approved in the browser, it is connected", [editor.status, await p.text()]);
    await p.ev("[...document.querySelectorAll('.section-title, h2, h3')].find((x) => x.textContent.includes('Code editors'))?.scrollIntoView()");
    ok(Array.isArray((await editor.call("ws.list")).workspaces ?? await editor.call("ws.list")), "and gets the workspaces");
    await p.shot("static-editor-on");
    await p.ev("[...document.querySelectorAll('.item')].find((x) => /VS Code/.test(x.textContent) && /Connected/.test(x.textContent)).querySelector('button').click()");
    ok(await wait(() => editor.status.s === "wait"), "removed there, it has to ask again", editor.status);
  } finally { editor.stop(); }

  // ---------- a backup of all devices ----------
  writeFileSync(join(alpha.dir, "personas-check.json"), "alpha's"); writeFileSync(join(bravo.dir, "personas-check.json"), "bravo's");
  await p.go("#/account"); await p.ev("(() => { const was = URL.createObjectURL; URL.createObjectURL = (b) => { window.saved = b; return was(b); }; })()");
  await p.press("Back up devices");
  ok(await p.until("document.querySelectorAll('.item input[type=checkbox]:checked').length === 2"), "both devices can be backed up", await p.text());
  const secret = await p.ev("document.querySelector('#backup-password').value") as string;
  await p.shot("static-backup"); await p.press("Back up 2 devices");
  ok(await p.until("!!document.querySelector('a[download$=\".doroko\"]')", 60_000), "and are, into one file", await p.text() + alpha.log().slice(-500));
  await p.shot("static-backup-done");
  const file = join(tmp, "all.doroko"), pass = join(tmp, "backup-password");
  writeFileSync(file, Buffer.from(await p.ev("new Promise((done) => { const r = new FileReader(); r.onload = () => done(r.result.split(',')[1]); r.readAsDataURL(window.saved); })") as string, "base64")); writeFileSync(pass, secret);
  ok(![alpha, bravo].some((x) => x.log().includes(secret)) && !/backup.start \{/.test(alpha.log()), "no password or key is in a log");
  const inside = cli(alpha, "restore", file, "--list", "--password-file", pass); await inside.done;
  ok(inside.out.includes(a) && inside.out.includes(b) && !inside.out.includes("with its keys"), "the file has both, without their keys", inside.out);
  const key = readFileSync(join(bravo.dir, "identity.json"), "utf8");
  writeFileSync(join(bravo.dir, "personas-check.json"), "changed since");
  const back2 = cli(bravo, "restore", file, "--yes", "--password-file", pass); await back2.done;
  ok(back2.p.exitCode === 0 && readFileSync(join(bravo.dir, "personas-check.json"), "utf8") === "bravo's" && readFileSync(join(bravo.dir, "identity.json"), "utf8") === key, "doroko restore picks this device's part, and the device keeps its key", back2.out);
  const pid = () => JSON.parse(readFileSync(join(bravo.dir, "status.json"), "utf8")).pid as number; // what it started sees the local network: one of ours takes over
  await wait(() => pid() !== bravo.up!.pid, 15_000); ok(pid() !== bravo.up!.pid, "and starts the daemon again", back2.out);
  process.kill(pid()); await Bun.sleep(500); bravo.run();
  await p.ev("document.querySelector('[aria-label=Close], .sheet-close')?.click()");
  await p.go("#/devices"); ok(await wait(both, 75_000), "the restored device is back in the account", [await list(p), bravo.log().slice(-900)]);

  // ---------- a release ----------
  for (const [f, what] of [["install.sh", "RELAYS="], ["install.ps1", "$Relays"]] as const) {
    if (f === "install.ps1" && !plat.startsWith("windows")) continue;
    const s = await (await fetch(HOME + f)).text();
    ok(s.includes(what) && s.includes(`http://127.0.0.1:${PORT}/releases/download/v${DAEMON_VERSION}/doroko-daemon-`) && !/\{\{[A-Z_0-9]+\}\}/.test(s), `the site has ${f}, for this release`, s.slice(0, 600));
  }
  const older = box("charlie", true); older.env.DOROKO_UNSUPERVISED = "1"; // nothing would start it again
  const c = await add(p, "charlie", older);
  await p.go(`#/d/${c}`);
  ok(await p.until(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === ${JSON.stringify("Approve v" + DAEMON_VERSION)} && !b.disabled)`, 40_000), "an older daemon's page offers the update", await p.text());
  await p.shot("static-update");
  await p.press("Approve v" + DAEMON_VERSION);
  ok(await wait(() => Bun.spawnSync([older.exe!, "version"], { env: older.env }).stdout.toString().trim() === DAEMON_VERSION, 45_000), "approved there, the device installs it from the releases page", await p.text() + older.log().slice(-900));
  ok(await wait(() => JSON.parse(readFileSync(join(older.dir, "status.json"), "utf8")).version === DAEMON_VERSION, 20_000), "and starts again as the new version", older.log().slice(-900));
  await p.go(`#/d/${a}`); await p.has("proj-alpha");

  // ---------- every page works without a server ----------
  for (const page of ["", "account", "calendar", "agents", "learn", "network", "inbox", "usage"]) {
    await p.go("#/" + page); await Bun.sleep(700);
    const t = await p.text(); if (/HTTP 404|something went wrong|not found/i.test(t)) ok(false, `page "${page}" opens`, t);
  }
  await p.go("#/account"); await p.has("Finding devices"); await p.shot("static-account");
  ok(!(await p.ev(`[...document.querySelectorAll('button')].some((b) => /^(Server first|Server only)$/.test(b.textContent.trim()))`)), "the settings offer no server here", await p.text());
  ok(!asked.some((x) => /\/api\/|\/ws/.test(x)) && asked.every((x) => x.startsWith("GET /doroko/") || x === "GET /favicon.ico"), "the host is asked for nothing but files in its folder", [...new Set(asked)].filter((x) => !x.startsWith("GET /doroko/") || /api|ws/.test(x)));
  ok(!p.errors.length, "the page's own rules block nothing it needs", p.errors);
  const all = JSON.stringify([one.seen, two.seen]);
  ok(one.seen.length > 0 && ![a, b, c, "alpha", "bravo", "proj-", "e2e.", "candidate"].some((x) => all.includes(x)), "the relays see no names, ids or addresses");

  // ---------- a page that frames it, and the widgets' page ----------
  const evil = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(`<body><iframe src="http://localhost:${PORT}/doroko/${new URL(req.url).pathname.slice(1)}"></iframe><script>window.got=[];addEventListener("message",(e)=>got.push(e.data))</script>`, { headers: { "content-type": "text/html" } }) });
  const q = await tab(`http://127.0.0.1:${evil.port}/widget-frame.html`); await Bun.sleep(1000);
  ok((await q.ev("got.length")) === 0, "the widgets' page does nothing for another site");
  ok(await p.ev(`new Promise((done) => { const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-scripts"); f.src = "widget-frame.html"; addEventListener("message", (e) => { if (e.source === f.contentWindow) { f.remove(); done(e.data.t === "ready"); } }); setTimeout(() => done(false), 5000); document.body.append(f); })`), "and works in the app's own sandbox");
  ok(await p.ev(`new Promise((done) => { const f = document.createElement("iframe"); f.src = "./"; f.onload = () => setTimeout(() => { const t = f.contentDocument.body.textContent; f.remove(); done(t === "Open Doroko in a tab of its own."); }, 800); document.body.append(f); })`), "the app does not open in a frame");
  evil.stop(true);

  // ---------- the host is gone ----------
  await wait(() => p.ev("navigator.serviceWorker.ready.then((r) => !!r.active)"));
  host.kill(); await host.exited;
  await p.go(`#/d/${a}`); await p.reload();
  ok(await p.has("proj-alpha", 45_000), "with the web host gone, the app still opens and reaches a device", await p.text());
  host = await serve();

  // ---------- the account in another browser ----------
  ok(await wait(async () => { const r = cli(alpha, "account"); await r.done; return r.out.includes("kept here"); }, 90_000), "the device has the recovery copy", cli(alpha, "account").out);
  const back = cli(alpha, "account", "recover", "--relays");
  await wait(() => back.out.includes("Keep this running"), 30_000);
  const once = /([A-Z2-9]{4}-){4}[A-Z2-9]{4}/.exec(back.out)?.[0] ?? "";
  ok(once && back.out.includes(HOME.replace(/\/$/, "")) , "the device gives a code for another browser, and the app's address", back.out);
  const r = await tab(HOME + "#recover");
  await r.type("#device-code", once); await r.type("#code", code); await r.shot("static-recover"); await r.press("Restore identity");
  ok(await r.until("!!document.querySelector('.nav')", 45_000), "the account opens there", await r.text());
  await r.go("#/devices");
  ok(await wait(() => list(r).then((l) => Object.values(l).filter(Boolean).length === 3), 75_000), "with all devices online", [await list(r), await r.text()]);
  ok(!r.errors.length, "and no error on the page", r.errors);

  // ---------- the copy a device serves itself ----------
  const mine = PORT + 5000, local = `http://127.0.0.1:${mine}/`;
  ok(await fetch(local).then(() => false, () => true), "a device serves no web app by itself");
  const on = cli(alpha, "web", "on", "--port", String(mine)); await on.done;
  ok(on.out.includes(local) && on.out.includes("account recover --relays"), "doroko web starts it and says what to do", on.out + alpha.log().slice(-500));
  ok((await fetch(local + "release.sig.json")).ok, "it knows the newest release");
  host.kill(); await host.exited;
  const again = cli(alpha, "account", "recover", "--relays"); await wait(() => again.out.includes("Keep this running"), 30_000);
  const l = await tab(local + "#recover");
  ok(await l.ev("document.querySelector('meta[name=doroko-site]').content + '/'") === HOME, "its page names the site for devices added from there");
  await l.type("#device-code", /([A-Z2-9]{4}-){4}[A-Z2-9]{4}/.exec(again.out)?.[0] ?? ""); await l.type("#code", code); await l.press("Restore identity");
  ok(await l.until("!!document.querySelector('.nav')", 45_000), "the account opens there with the site down", await l.text());
  await l.go("#/devices");
  ok(await wait(() => list(l).then((x) => Object.values(x).filter(Boolean).length === 3), 75_000), "with all devices online", [await list(l), await l.text()]);
  await l.shot("static-local");
  ok(!l.errors.length, "and its rules block nothing it needs", l.errors);
  await cli(alpha, "web", "off").done;
  ok(await wait(() => fetch(local).then(() => false, () => true), 5000), "doroko web off stops it");
}

/** One device is removed while another is off and a browser is closed. Neither a server nor the local network helps them. */
async function removedMeanwhile() {
  const p = await tab(HOME + "#login");
  await p.press("Create new account (local)"); await p.until("!!document.querySelector('.recovery-code')");
  const code = await p.ev("document.querySelector('.recovery-code').textContent") as string;
  await p.press("Dismiss").catch(() => p.press("I saved both"));
  const hotel = box("hotel"), sierra = box("sierra"), xray = box("xray"), h = await add(p, "hotel", hotel), s = await add(p, "sierra", sierra), x = await add(p, "xray", xray);
  const kept = (b: Box) => { try { return JSON.parse(readFileSync(join(b.dir, "catchup.json"), "utf8")) as { tag: string; since: number; browsers: Record<string, unknown>; relays: Record<string, string[]> }; } catch { return { tag: "", since: 0, browsers: {}, relays: {} }; } };
  const stop = async (b: Box) => { b.up!.kill(); await b.up!.exited; }, from = (b: Box) => { const n = b.log().length; return () => b.log().slice(n); };
  await wait(async () => { const r = cli(hotel, "account"); await r.done; return r.out.includes("kept here"); }, 90_000);
  const back = cli(hotel, "account", "recover", "--relays"); await wait(() => back.out.includes("Keep this running"), 30_000);
  const r = await tab(HOME + "#recover");
  await r.type("#device-code", /([A-Z2-9]{4}-){4}[A-Z2-9]{4}/.exec(back.out)?.[0] ?? ""); await r.type("#code", code); await r.press("Restore identity");
  ok(await r.until("!!document.querySelector('.nav')", 45_000), "and a second browser", await r.text());
  await r.go("#/devices");
  ok(await wait(() => [hotel, sierra, xray].every((b) => Object.keys(kept(b).browsers).length === 2), 90_000), "each device gave both browsers a secret of their own", [hotel, sierra, xray].map(kept));
  ok(await wait(() => [s, x].every((d) => kept(hotel).relays[d]) && kept(sierra).relays[h], 90_000), "the devices are connected to each other", [hotel, sierra, xray].map(kept));
  const old = kept(hotel).tag;
  ok(old && [sierra, xray].every((b) => kept(b).tag === old) && !kept(hotel).since, "all go by the same secret");

  // ---------- removed while the others are away ----------
  await r.open("about:blank"); await stop(sierra); await stop(xray);
  await p.go(`#/d/${x}`); await wait(() => p.ev(`[...document.querySelectorAll("button, summary")].find((b) => b.textContent.includes("Manage device")).click(), true`)); await p.press("Remove from account");
  ok(await wait(() => kept(hotel).tag !== old, 60_000), "with it removed, the device that is on makes a new secret", await p.text() + hotel.log().slice(-600));
  await p.open("about:blank"); await stop(hotel);
  const sl = from(sierra), xl = from(xray), hl = from(hotel), met = (log: string) => /channel to .* \(set up by /.test(log);
  xray.run(); sierra.run();
  ok(await wait(() => met(sl() + xl()), 90_000) && kept(sierra).tag === old, "the one that was off meets the removed one first, and knows nothing yet", sl() + "\n---\n" + xl());
  const after = from(xray); hotel.run();
  ok(await wait(() => kept(sierra).tag === kept(hotel).tag && kept(hotel).tag !== old, 120_000), "it still finds the other, and has the new secret", sl().slice(-900) + "\n---\n" + hl().slice(-900));
  await Bun.sleep(12_000);
  ok(kept(xray).tag === old && kept(sierra).tag === kept(hotel).tag && !met(after()), "the removed one learned nothing, and reached nobody again", [kept(xray), after().slice(-900)]);

  // ---------- the browser that was closed ----------
  await stop(hotel); await stop(sierra);
  await r.open(HOME + "#/devices");
  ok(await wait(() => list(r).then((l) => Object.keys(l).length === 3 && Object.values(l).filter(Boolean).length === 1), 60_000), "the browser that was closed meets the removed one first: only that is on", await list(r));
  hotel.run(); sierra.run();
  ok(await wait(() => list(r).then((l) => Object.keys(l).length === 2 && Object.values(l).every(Boolean)), 150_000), "it still finds the others, and no longer lists the removed one", [await list(r), await r.text(), hl().slice(-600)]);
  await r.reload(); await r.go("#/devices");
  ok(await wait(() => list(r).then((l) => Object.keys(l).length === 2 && Object.values(l).every(Boolean)), 60_000), "opened again it is the same", await list(r));
  ok(await wait(() => Object.values(kept(hotel).browsers as Record<string, { tag: string }>).some((b) => b.tag === kept(hotel).tag), 30_000), "and it has the new secret", kept(hotel));
  ok(!r.errors.length && !p.errors.length, "no error on the page", [r.errors, p.errors]);
}

async function server() {
  const p = await tab(HOME + "#login");
  await p.press("Create new account"); await p.until("!!document.querySelector('.recovery-code')"); await p.press("Dismiss").catch(() => p.press("I saved both"));
  const alpha = box("alpha"), a = await add(p, "alpha", alpha, "Add it without the server"), status = () => JSON.parse(readFileSync(join(alpha.dir, "status.json"), "utf8"));
  await p.go(`#/d/${a}`);
  ok(await p.has("proj-alpha", 40_000) && await p.has("Met through 127.0.0.1"), "a device that does not use the server works here, met through a relay", await p.text());
  await p.reload(); await p.go("#/devices");
  const online = () => list(p).then((l) => Object.values(l).filter(Boolean).length === 1);
  ok(await wait(online, 30_000) && !(await p.text()).includes("Server unreachable"), "it is listed as online while the server is there and does not know it", [await list(p), await p.text()]);
  await p.shot("server-devices");
  const run = async (...args: string[]) => { const r = cli(alpha, ...args); await r.done; await Bun.sleep(100); return r.out; };
  ok(/Uses no Doroko server/.test(await run("server")), "doroko server says it uses none");
  const joined = await run("server", HOME.slice(0, -1));
  ok(await wait(() => status().state === "connected" && status().serverVersion, 25_000) && config(alpha).server === HOME.slice(0, -1), "told of the server, it connects there without being added again", joined + alpha.log().slice(-700));
  await p.reload(); await p.go("#/account"); await p.press("Server only");
  ok(await wait(() => !one.connections() && !two.connections(), 20_000), "with Server only, nothing uses a relay", [one.connections(), two.connections()]);
  await p.reload(); await p.go("#/devices");
  ok(await wait(online, 30_000), "and it is online by the server's word", await list(p));
  ok(/only be found through relays/.test(await run("server", "off")) && config(alpha).server, "it does not leave the server while relays are off: nobody would find it");
  await p.go("#/account"); await p.press("Relays first");
  await wait(() => one.connections() > 0);
  const left = await run("server", "off");
  ok(await wait(() => status().state === "connected" && /relays/.test(status().relays ?? ""), 25_000) && !config(alpha).server, "with relays on it leaves", left + alpha.log().slice(-700));
  await p.reload(); await p.go("#/devices");
  ok(await wait(online, 45_000), "and stays in the list", await list(p));
  ok(!p.errors.length, "no error on the page", p.errors);
}

try {
  process.env.DOROKO_BROWSER_PATH = exe;
  const mine = { l: process.env.LOCALAPPDATA, x: process.env.XDG_CONFIG_HOME };
  process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = join(tmp, "viewer"); // its PID file
  host = await serve();
  viewer = await launch({ width: 1280, height: 800 });
  process.env.LOCALAPPDATA = mine.l; process.env.XDG_CONFIG_HOME = mine.x;

  if (withServer) await server(); else if (away) await removedMeanwhile(); else await site();
} catch (e) { failed++; console.log("CRASH", at(), e); }
finally {
  one.stop(); two.stop(); umami.stop(true); host?.kill();
  viewer?.stop?.();
  for (const b of boxes) try { process.kill(JSON.parse(readFileSync(join(b.dir, "status.json"), "utf8")).pid); } catch { /* not running */ }
  for (const x of procs) x.kill();
  await Promise.all(procs.map((x) => x.exited));
  await Bun.sleep(800);
  if (process.env.KEEP) console.log("kept", tmp); else try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
