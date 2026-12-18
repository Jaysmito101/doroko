// Hermetic end-to-end test: real server + real daemon (from source) + a throwaway HOME with a git repo.
// Run: bun scripts/e2e.ts
import { PROTOCOL_VERSION } from "../shared/version.ts";
import { createHmac, randomBytes } from "node:crypto";
import { cpSync, copyFileSync, existsSync, utimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rawMachineId } from "../daemon/hwid.ts";

const root = join(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "doroko-e2e-"));
const home = join(tmp, "home"), data = join(tmp, "data"), repo = join(home, "proj");
mkdirSync(repo, { recursive: true });
const PORT = 8800 + Math.floor(Math.random() * 100);
/** Windows keeps an exe locked for a moment after its process dies: retry the copy instead of failing on EBUSY. */
async function copyRetry(from: string, to: string) {
  for (let tries = 0; ; tries++) { try { copyFileSync(from, to); return; } catch (e) { if (tries >= 20 || (e as any).code !== "EBUSY") throw e; await Bun.sleep(300); } }
}
const B = `http://localhost:${PORT}`;

let pass = 0, fail = 0;
const ok = (cond: unknown, name: string, extra = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && extra ? "  -> " + extra : ""}`); };
const sh = (cwd: string, ...args: string[]) => Bun.spawnSync(args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, "gitconfig") } });
const git = (...a: string[]) => sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", ...a);

writeFileSync(join(home, ".gitconfig"), ["[user]", "  name = t", "  email = t@t", ""].join("\n"));
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
writeFileSync(join(repo, ".env"), "TOP_SECRET=1\n");
git("add", "-A"); git("commit", "-qm", "init");

process.env.DOROKO_DATA = data; process.env.DOROKO_PORT = String(PORT); process.env.DOROKO_PUBLIC_URL = B;
process.env.DOROKO_REDEEM_LIMIT = "60"; // this script enrolls well over the default 10 devices per 15 minutes from one address
process.env.DOROKO_TASK = "DorokoE2eNoSuchTask"; // every daemon and CLI started below inherits this: none may ever query, stop or delete the real scheduled task
const { db } = await import("../server/db.ts");
db.query("INSERT INTO users (username,pw_hash,created_at) VALUES (?,?,?)").run("tester", await Bun.password.hash("correct-horse-battery", { algorithm: "argon2id" }), Date.now());

// The server serves daemon builds from DOROKO_DIST. Build a throwaway dist holding the CURRENT daemon for this platform
// (and an "old" 0.0.1 build to update from), so the self-update path is tested with real compiled binaries.
const HOST_KEY = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
const DAEMON_FILE: Record<string, string> = { "windows-x64": "doroko-daemon-windows-x64.exe", "linux-x64": "doroko-daemon-linux-x64", "linux-arm64": "doroko-daemon-linux-arm64", "linux-x64-musl": "doroko-daemon-linux-x64-musl", "linux-arm64-musl": "doroko-daemon-linux-arm64-musl", "darwin-x64": "doroko-daemon-darwin-x64", "darwin-arm64": "doroko-daemon-darwin-arm64" };
const tmpDist = join(tmp, "dist");
mkdirSync(join(tmpDist, "daemon"), { recursive: true });
cpSync(join(root, "dist", "web"), join(tmpDist, "web"), { recursive: true });
const { ed25519 } = await import("@noble/curves/ed25519.js");
const { signManifest } = await import("../shared/release.ts");
const { PROTOCOL_VERSION: E2E_PROTO } = await import("../shared/version.ts");
const e2eSk = ed25519.utils.randomSecretKey();
const e2ePkHex = Buffer.from(ed25519.getPublicKey(e2eSk)).toString("hex");
const e2eKeysJson = JSON.stringify([{ id: "e2e-key", pubHex: e2ePkHex }]);
const compile = (out: string, version?: string) => Bun.spawnSync([process.execPath, "build", "daemon/main.ts", "--compile", "--minify", "--outfile", out,
  "--define", `process.env.DOROKO_RELEASE_PUBKEYS=${JSON.stringify(e2eKeysJson)}`,
  ...(version ? ["--define", `process.env.DOROKO_BUILD_VERSION=${JSON.stringify(version)}`] : [])], { cwd: root, stdout: "ignore", stderr: "pipe" }).exitCode === 0;
const curOut = join(tmpDist, "daemon", DAEMON_FILE[HOST_KEY]!);
const haveBuilds = !!DAEMON_FILE[HOST_KEY] && compile(curOut) && compile(join(tmp, "doroko-old" + (process.platform === "win32" ? ".exe" : "")), "0.0.1");
if (haveBuilds) {
  const pkgV = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string;
  const buf = readFileSync(curOut);
  const sha = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
  const signed = signManifest({
    version: pkgV, protocol: E2E_PROTO, minDaemonProtocol: E2E_PROTO, releaseSeq: 1,
    issuedAt: Date.now(), expiresAt: Date.now() + 3600_000,
    platforms: { [HOST_KEY]: { sha256: sha, size: buf.length } },
  }, "e2e-key", Buffer.from(e2eSk).toString("hex"));
  writeFileSync(join(tmpDist, "daemon", "manifest.sig.json"), JSON.stringify(signed));
}
process.env.DOROKO_DIST = tmpDist;
process.env.DOROKO_RELEASE_PUBKEYS = e2eKeysJson;
process.env.DOROKO_ALLOW_UNSIGNED_DAEMONS = "1";

const procs: Bun.Subprocess[] = [];
const srv = Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, env: { ...process.env }, stdout: "pipe", stderr: "inherit" });
procs.push(srv);
// capture the server's log so the test can check what it says (and, above all, what it never says)
let serverLog = "";
void (async () => { for await (const chunk of srv.stdout as ReadableStream<Uint8Array>) serverLog += new TextDecoder().decode(chunk); })();
const fakeBin = join(tmp, "fakebin"); mkdirSync(fakeBin, { recursive: true });
Bun.spawnSync([process.execPath, "build", "--compile", join(root, "scripts", "fake-agent.ts"), "--outfile", join(fakeBin, "claude" + (process.platform === "win32" ? ".exe" : ""))], { cwd: root, stdout: "ignore", stderr: "inherit" });
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
const dEnv = { ...process.env, [pathKey]: fakeBin + (process.platform === "win32" ? ";" : ":") + (process.env[pathKey] ?? ""), USERPROFILE: home, HOME: home, LOCALAPPDATA: join(home, "AppData", "Local"), XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: join(tmp, "gitconfig") };

let cookie = "", csrf = "";
async function call(path: string, method = "GET", body?: unknown, hdr: Record<string, string> = {}) {
  const r = await fetch(B + path, { method, headers: { origin: B, cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(method !== "GET" ? { "x-csrf-token": csrf } : {}), ...hdr }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0]!;
  return { status: r.status, data: (await r.json().catch(() => ({}))) as any };
}
const login = async (code?: string) => { cookie = ""; const r = await call("/api/login", "POST", { username: "tester", password: "correct-horse-battery", ...(code ? { code } : {}) }); if (r.status === 200) csrf = r.data.csrf; return r; };
let devId = "";
const rpc = (method: string, params: any = {}) => call(`/api/devices/${devId}/rpc`, "POST", { method, params });

function totp(secret: string, step = Math.floor(Date.now() / 30000)) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = 0, v = 0; const key: number[] = [];
  for (const ch of secret) { v = (v << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { key.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", Buffer.from(key)).update(msg).digest(); const o = h[h.length - 1]! & 15;
  return String((((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!) % 1_000_000).padStart(6, "0");
}

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + "/")).status) break; } catch { await Bun.sleep(100); } }

  // ---- auth basics ----
  ok((await call("/api/devices", "GET", undefined, { cookie: "" })).status === 401, "unauthenticated is rejected");
  // ---- the installable web app: page, icons and manifest are served with the right types and the strict security headers ----
  {
    const page = await fetch(B + "/");
    const html = await page.text();
    const csp = page.headers.get("content-security-policy") ?? "";
    ok(page.status === 200 && /manifest-src 'self'/.test(csp) && /img-src 'self' data:/.test(csp) && /default-src 'none'/.test(csp) && !/unsafe-inline|unsafe-eval/.test(csp), "the page is served with a strict content security policy");
    const apple = /rel="apple-touch-icon" href="\.?\/?([^"]+)"/.exec(html)?.[1] ?? "";
    const ar = await fetch(B + "/" + apple);
    const ab = Buffer.from(await ar.arrayBuffer());
    ok(apple.endsWith(".png") && ar.status === 200 && /image\/png/.test(ar.headers.get("content-type") ?? "") && ab.subarray(1, 4).toString() === "PNG" && ab.readUInt32BE(16) === 180, "the iOS home-screen icon is served as a real 180px PNG");
    const mhref = /rel="manifest" href="\.?\/?([^"]+)"/.exec(html)?.[1] ?? "";
    const mr = await fetch(B + "/" + mhref);
    const manifest = await mr.json();
    ok(mr.status === 200 && /manifest\+json/.test(mr.headers.get("content-type") ?? "") && manifest.display === "standalone", "the web app manifest is served with its own content type");
    let allIcons = manifest.icons.length >= 3;
    for (const i of manifest.icons) { const r = await fetch(new URL(i.src, B + "/" + mhref).toString()); if (r.status !== 200 || !String(r.headers.get("content-type")).startsWith(i.type)) allIcons = false; }
    ok(allIcons, "every icon the manifest names is there, with the type it claims");
    ok((await fetch(B + "/..%2f..%2fetc%2fpasswd")).status !== 200 && (await fetch(B + "/dist/../package.json")).status !== 200, "static serving cannot be walked out of the web folder");
  }
  ok((await call("/api/login", "POST", { username: "tester", password: "x" })).status === 401, "bad password rejected");
  ok((await login()).status === 200, "login ok");
  ok((await call("/api/enroll", "POST", {}, { origin: "http://evil.example" })).status === 403, "foreign Origin rejected");
  const noCsrf = await fetch(B + "/api/enroll", { method: "POST", headers: { origin: B, cookie } });
  ok(noCsrf.status === 403, "missing CSRF token rejected");

  // ---- enroll + connect daemon ----
  const en = await call("/api/enroll", "POST", { platform: "linux" });
  const tok = /DOROKO_TOKEN='([^']+)'/.exec(en.data.command)![1]!;
  const enr = Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...dEnv, DOROKO_TOKEN: tok } });
  ok(enr.exitCode === 0, "daemon enrolls", enr.stderr.toString());
  ok(Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...dEnv, DOROKO_TOKEN: tok } }).exitCode !== 0, "enrollment token is single-use");
  procs.push(Bun.spawn([process.execPath, "daemon/main.ts", "run"], { cwd: root, env: dEnv, stdout: "ignore", stderr: "inherit" }));
  for (let i = 0; i < 60; i++) { const d = (await call("/api/devices")).data[0]; if (d?.online) { devId = d.id; break; } await Bun.sleep(150); }
  ok(!!devId, "daemon connects and shows online");

  // ---- daemon CLI: status / logs ----
  const cli = (...a: string[]) => Bun.spawnSync([process.execPath, "daemon/main.ts", ...a], { cwd: root, env: dEnv });
  const stj = cli("status", "--json");
  const stv = JSON.parse(stj.stdout.toString() || "{}");
  ok(stj.exitCode === 0 && stv.running === true && stv.state === "connected", "cli status --json reports connected (exit 0)");
  ok(/connected for/.test(cli("status").stdout.toString()), "cli status prints a human summary");
  ok(/connected/.test(cli("logs", "-n", "10").stdout.toString()), "cli logs prints the daemon log");
  ok(cli("bogus").exitCode !== 0, "cli rejects unknown commands");
  const doc = cli("doctor"), docOut = doc.stdout.toString();
  ok(doc.exitCode === 0 && /connected to the server/.test(docOut) && /accepts this device's credentials/.test(docOut) && /daemon is up to date/.test(docOut) && /git version/.test(docOut), "cli doctor reports a healthy device (exit 0)", docOut);
  const emptyHome = join(tmp, "home-empty"); mkdirSync(emptyHome, { recursive: true });
  const docNone = Bun.spawnSync([process.execPath, "daemon/main.ts", "doctor"], { cwd: root, env: { ...dEnv, HOME: emptyHome, USERPROFILE: emptyHome, LOCALAPPDATA: join(emptyHome, "AppData", "Local"), XDG_CONFIG_HOME: join(emptyHome, ".config") } as any });
  ok(docNone.exitCode === 1 && /not enrolled/.test(docNone.stdout.toString()), "cli doctor on an un-enrolled machine says so (exit 1)");

  // ---- a second device removed with `uninstall --yes` (CLI) disappears from the dashboard ----
  const home2 = join(tmp, "home2");
  mkdirSync(home2, { recursive: true });
  const dEnv2 = { ...dEnv, HOME: home2, USERPROFILE: home2, LOCALAPPDATA: join(home2, "AppData", "Local"), XDG_CONFIG_HOME: join(home2, ".config") };
  const en2 = await call("/api/enroll", "POST", { platform: "linux" });
  const tok2 = /DOROKO_TOKEN='([^']+)'/.exec(en2.data.command)![1]!;
  ok(Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...dEnv2, DOROKO_TOKEN: tok2 } }).exitCode === 0, "second device enrolls");
  const countDevices = async () => (await call("/api/devices")).data.length;
  ok((await countDevices()) === 2, "dashboard lists two devices");

  // ---- re-running the install command on a machine that is already set up renews it, never adds a duplicate ----
  const newTok = async () => /DOROKO_TOKEN='([^']+)'/.exec((await call("/api/enroll", "POST", { platform: "linux" })).data.command)![1]!;
  const cfgOf = (env: Record<string, string | undefined>) => join(process.platform === "win32" ? env.LOCALAPPDATA! : process.platform === "darwin" ? join(env.HOME!, "Library", "Application Support") : env.XDG_CONFIG_HOME!, process.platform === "win32" || process.platform === "darwin" ? "Doroko" : "doroko", "config.json");
  const enrollAs = async (env: Record<string, string | undefined>) => Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...env, DOROKO_TOKEN: await newTok() } as any });
  const id2 = JSON.parse(readFileSync(cfgOf(dEnv2), "utf8")).deviceId as string;
  const again = await enrollAs(dEnv2);
  ok(again.exitCode === 0 && /kept this device/.test(again.stdout.toString()), "re-running enroll with a new token keeps the existing device", again.stdout.toString() + again.stderr.toString());
  ok((await countDevices()) === 2 && JSON.parse(readFileSync(cfgOf(dEnv2), "utf8")).deviceId === id2, "…and adds no duplicate");
  if (rawMachineId()) {
    const cfg2 = () => JSON.parse(readFileSync(cfgOf(dEnv2), "utf8")) as { deviceId: string; secret: string };
    const devOnline = async (id: string) => !!((await call("/api/devices")).data as any[]).find((x) => x.id === id)?.online;
    // an ONLINE device with the same machine hash is another live machine (e.g. a cloned VM): never taken over
    const p2 = Bun.spawn([process.execPath, "daemon/main.ts", "run"], { cwd: root, env: dEnv2 as any, stdout: "ignore", stderr: "ignore" });
    procs.push(p2);
    for (let i = 0; i < 60 && !(await devOnline(id2)); i++) await Bun.sleep(150);
    const oldSecret = cfg2().secret;
    rmSync(cfgOf(dEnv2));
    const clone = await enrollAs(dEnv2);
    const cloneId = cfg2().deviceId;
    ok(clone.exitCode === 0 && cloneId !== id2 && (await countDevices()) === 3, "an online device with the same machine hash is not taken over (a new device is added)", clone.stdout.toString() + clone.stderr.toString());
    p2.kill(); await p2.exited;
    for (let i = 0; i < 60 && (await devOnline(id2)); i++) await Bun.sleep(150);
    await call(`/api/devices/${cloneId}`, "DELETE");
    // config lost while the device is offline: the same machine renews it (same id, new secret)
    rmSync(cfgOf(dEnv2));
    const lost = await enrollAs(dEnv2);
    ok(lost.exitCode === 0 && /renewed this machine's existing device/.test(lost.stdout.toString()) && cfg2().deviceId === id2 && cfg2().secret !== oldSecret, "config lost: the same machine renews its offline device (new secret)", lost.stdout.toString() + lost.stderr.toString());
    ok((await countDevices()) === 2, "…still no duplicate");
    ok((await fetch(B + "/api/device/whoami", { headers: { authorization: `Bearer ${id2}.${oldSecret}` } })).status === 401, "…and the old secret no longer works");
  } else console.log("  (skipped machine-hash checks: no machine id on this system)");
  const un = Bun.spawnSync([process.execPath, "daemon/main.ts", "uninstall", "--yes"], { cwd: root, env: dEnv2 });
  ok(un.exitCode === 0 && /removed this device from the dashboard/.test(un.stdout.toString()), "cli uninstall removes the device from the dashboard", un.stdout.toString() + un.stderr.toString());
  ok((await countDevices()) === 1, "uninstalled device is gone from the dashboard");

  // ---- force remove: the server deletes a device (online or offline) and the device's CLI says so ----
  const enrollHome = async (name: string) => {
    const h = join(tmp, name); mkdirSync(h, { recursive: true });
    const env = { ...dEnv, HOME: h, USERPROFILE: h, LOCALAPPDATA: join(h, "AppData", "Local"), XDG_CONFIG_HOME: join(h, ".config") };
    const t = /DOROKO_TOKEN='([^']+)'/.exec((await call("/api/enroll", "POST", { platform: "linux" })).data.command)![1]!;
    Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...env, DOROKO_TOKEN: t } });
    return { env, id: JSON.parse(readFileSync(cfgOf(env), "utf8")).deviceId as string }; // its own config says which device it is
  };
  const waitExit = async (p: Bun.Subprocess, ms: number) => { const t0 = Date.now(); while (p.exitCode === null && Date.now() - t0 < ms) await Bun.sleep(200); return p.exitCode; };
  const cliAs = (env: Record<string, string | undefined>, ...a: string[]) => Bun.spawnSync([process.execPath, "daemon/main.ts", ...a], { cwd: root, env: env as any });

  // (a) removed while OFFLINE: the daemon is not running when the server deletes it
  const offDev = await enrollHome("home-offDev");
  ok((await call(`/api/devices/${offDev.id}`, "DELETE")).status === 200, "force remove works for an offline device");
  const offProc = Bun.spawn([process.execPath, "daemon/main.ts", "run"], { cwd: root, env: offDev.env as any, stdout: "ignore", stderr: "ignore" });
  procs.push(offProc);
  ok((await waitExit(offProc, 20_000)) === 0, "daemon stops (exit 0) once it learns the server removed it");
  const offSt = cliAs(offDev.env, "status", "--json");
  ok(offSt.exitCode === 3 && JSON.parse(offSt.stdout.toString()).state === "revoked", "cli status --json reports revoked (exit 3)");
  ok(/removed/i.test(cliAs(offDev.env, "status").stdout.toString()), "cli status tells the user the server removed the device");
  const offStart = cliAs(offDev.env, "start");
  ok(offStart.exitCode !== 0 && /removed/i.test(offStart.stderr.toString()), "cli start refuses for a removed device");
  const docOff = cliAs(offDev.env, "doctor");
  ok(docOff.exitCode === 1 && /removed this device/.test(docOff.stdout.toString()), "cli doctor diagnoses a device the server removed (exit 1)", docOff.stdout.toString());

  // (b) removed while ONLINE
  const onDev = await enrollHome("home-onDev");
  const onProc = Bun.spawn([process.execPath, "daemon/main.ts", "run"], { cwd: root, env: onDev.env as any, stdout: "ignore", stderr: "ignore" });
  procs.push(onProc);
  for (let i = 0; i < 60; i++) { const d = ((await call("/api/devices")).data as any[]).find((x) => x.id === onDev.id); if (d?.online) break; await Bun.sleep(150); }
  ok((await call(`/api/devices/${onDev.id}`, "DELETE")).status === 200, "force remove works for an online device");
  ok((await waitExit(onProc, 20_000)) === 0, "online daemon stops when removed");
  ok(JSON.parse(cliAs(onDev.env, "status", "--json").stdout.toString()).state === "revoked", "online-removed device also reports revoked");

  // re-enrolling clears the removed marker
  const t2 = /DOROKO_TOKEN='([^']+)'/.exec((await call("/api/enroll", "POST", { platform: "linux" })).data.command)![1]!;
  Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...onDev.env, DOROKO_TOKEN: t2 } as any });
  ok(JSON.parse(cliAs(onDev.env, "status", "--json").stdout.toString()).state !== "revoked", "enrolling again clears the removed marker");
  ok(((await call("/api/devices")).data as any[]).length === 2, "only the main device and the re-enrolled one remain");
  const reId = ((await call("/api/devices")).data as any[]).find((x) => x.id !== devId)!.id;
  await call(`/api/devices/${reId}`, "DELETE");

  // ---- rpc: allowlist + validation ----
  ok((await rpc("shell.bogus", { cmd: "calc" })).status === 400, "unknown rpc method rejected");
  ok((await rpc("peer.rpc", { from: "someone", env: { sid: "0123456789abcdef", seq: 1, iv: "AAAAAAAAAAAAAAAA", ct: "A".repeat(40) } })).status === 403 && (await rpc("shell.exec", { command: "echo hi" })).status === 400, "the dashboard is not a party to the encrypted channels between devices, and a plain shell.exec no longer exists");
  ok((await rpc("git.checkout", { ws: "x", branch: "--upload-pack=calc" })).status === 400, "option-injection ref rejected");
  ok((await rpc("fs.read", { ws: "x", path: "../../etc/passwd" })).status === 400, "path traversal rejected at the server");
  const ag = await rpc("agents.detect");
  ok(ag.status === 200 && ag.data.result.map((a: any) => a.id).join() === "claude-code,codex,opencode,antigravity", "agent detection returns all connectors");

  // ---- workspaces ----
  ok((await rpc("ws.add", { path: home })).status === 422, "cannot expose the whole home dir");
  ok((await rpc("ws.add", { path: join(home, ".ssh") })).status === 422, "cannot expose .ssh");
  ok((await rpc("ws.add", { path: tmpdir() })).status === 422, "cannot expose paths outside allowed roots");
  const br = await rpc("ws.browse", { path: "" });
  const pl = br.data.result?.places ?? [];
  ok(br.status === 200 && br.data.result.path === "" && pl[0]?.kind === "home" && pl[0]?.available === true, "folder browser starts at Places with Home first");
  if (process.platform === "win32") ok(pl.some((x: any) => x.kind === "drive" && /^[A-Z]:\\$/.test(x.path)), "folder browser lists Windows drives");
  ok(pl.filter((x: any) => x.kind === "drive" && x.available === false).every((x: any) => !!x.hint), "drives outside the allowed roots are locked with a hint");
  const homeList = await rpc("ws.browse", { path: pl[0].path });
  ok(homeList.data.result.dirs.some((d: any) => d.name === "proj" && d.isGit), "folder browser lists repo");
  ok(homeList.data.result.crumbs[0]?.name === "Home" && homeList.data.result.canSelect === false && homeList.data.result.parent === null, "home is a root: breadcrumb 'Home', not selectable, no parent");
  const pr = await rpc("ws.browse", { path: pl[0].path + (process.platform === "win32" ? "\\" : "/") + "proj" });
  ok(pr.data.result.canSelect === true && pr.data.result.isGit === true && pr.data.result.crumbs.length === 2 && !!pr.data.result.parent, "a repo folder is selectable and has breadcrumbs + parent");
  ok((await rpc("ws.browse", { path: "", hidden: "yes" })).status === 400, "browse rejects a non-boolean hidden flag");
  const outside = process.platform === "win32" ? "C:\\Windows" : "/etc";
  ok((await rpc("ws.browse", { path: outside })).status === 422, "browse refuses folders outside the allowed roots");

  // ---- owner-only policy via the CLI: allow a folder outside home, use it from the dashboard, take it back ----
  const outsideRoot = join(tmp, "outside-code"); mkdirSync(join(outsideRoot, "proj2"), { recursive: true });
  ok((await rpc("ws.browse", { path: outsideRoot })).status === 422 && (await rpc("ws.add", { path: join(outsideRoot, "proj2") })).status === 422, "a folder outside home is refused before it is allowed");
  const al = cli("allow", outsideRoot);
  ok(al.exitCode === 0 && /allowed:/.test(al.stdout.toString()), "cli allow accepts a folder", al.stdout.toString() + al.stderr.toString());
  ok(/outside-code/.test(cli("allow", "--list").stdout.toString()) && /outside-code/.test(cli("policy").stdout.toString()), "cli allow --list and cli policy show it");
  ok(cli("allow", outsideRoot).exitCode !== 0, "allowing the same folder twice is reported");
  const ob = await rpc("ws.browse", { path: outsideRoot });
  ok(ob.status === 200 && ob.data.result.dirs.some((d: any) => d.name === "proj2") && ob.data.result.crumbs[0].name === "outside-code", "the dashboard can browse it immediately (no restart)");
  ok(((await rpc("ws.browse", { path: "" })).data.result.places as any[]).some((x) => /outside-code/.test(x.path) && x.available), "it appears under Places");
  const oa = await rpc("ws.add", { path: join(outsideRoot, "proj2") });
  ok(oa.status === 200, "a workspace can be added inside it");
  await rpc("ws.remove", { ws: oa.data.result.id });
  const sshDir = join(home, ".ssh"); mkdirSync(sshDir, { recursive: true });
  ok(cli("allow", sshDir).exitCode !== 0, "protected credential folders can never be allowed");
  const dis = cli("disallow", outsideRoot);
  ok(dis.exitCode === 0 && (await rpc("ws.browse", { path: outsideRoot })).status === 422, "cli disallow closes it again immediately");
  ok(cli("disallow", home).exitCode !== 0, "the home folder cannot be disallowed");
  const agOn = cli("agents", "on");
  ok(agOn.exitCode === 0 && /ON/.test(agOn.stdout.toString()), "cli agents on enables agent sessions");
  cli("agents", "off");
  ok(/Agent sessions\s+off/.test(cli("policy").stdout.toString()), "cli agents off disables them again");
  ok(cli("updates", "--remote", "off").stdout.toString().includes("blocked") && cli("updates", "--remote", "on").stdout.toString().includes("allowed"), "cli updates toggles remote updates");
  const add = await rpc("ws.add", { path: repo });
  ok(add.status === 200, "add workspace", JSON.stringify(add.data));
  const ws = add.data.result.id;

  // ---- git workflow ----
  let st = (await rpc("git.status", { ws })).data.result;
  ok(st.branch === "main" && st.entries.length === 0, "status clean");
  writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\n"); writeFileSync(join(repo, "new.txt"), "hello\n"); writeFileSync(join(repo, "secret.pem"), "KEY");
  st = (await rpc("git.status", { ws })).data.result;
  ok(st.entries.some((e: any) => e.path === "a.txt" && e.worktree === "M") && st.entries.some((e: any) => e.path === "new.txt" && e.untracked), "status shows modified + untracked");
  ok(!st.entries.some((e: any) => e.path === "secret.pem"), "secret files hidden from status");
  const d1 = (await rpc("git.diff", { ws, mode: "working" })).data.result.diff;
  ok(d1.includes("+TWO") && d1.includes("-two"), "working diff");
  ok(!d1.includes("TOP_SECRET"), "diff never includes secret files");
  const d2 = (await rpc("git.diff", { ws, mode: "working", path: "new.txt" })).data.result.diff;
  ok(d2.includes("new file mode") && d2.includes("+hello"), "untracked file diff synthesized");
  ok((await rpc("git.diff", { ws, mode: "working", path: ".env" })).status === 422, "diff of a secret file refused");
  ok((await rpc("git.stage", { ws, paths: ["a.txt", "new.txt"] })).status === 200, "stage");
  ok((await rpc("git.diff", { ws, mode: "staged" })).data.result.diff.includes("+three"), "staged diff");
  ok((await rpc("git.commit", { ws, message: "second commit" })).status === 200, "commit");
  // ---- agent sessions: opt-in, read-only, never run repo-supplied agent config ----
  ok((await rpc("agent.run", { ws, agent: "bash", prompt: "hi" })).status === 400, "unknown agent id rejected");
  ok((await rpc("agent.run", { ws, agent: "codex", prompt: "   " })).status === 400, "empty prompt rejected");
  const off = await rpc("agent.run", { ws, agent: "codex", prompt: "hello" });
  ok(off.status === 422 && /disabled/.test(off.data.error), "agent sessions are off by default");
  const polDir = process.platform === "win32" ? join(dEnv.LOCALAPPDATA, "Doroko") : join(dEnv.XDG_CONFIG_HOME, "doroko");
  mkdirSync(polDir, { recursive: true });
  writeFileSync(join(polDir, "policy.json"), JSON.stringify({ agents: { enabled: true } }));
  // (aae1238 removed the repo-config refusal on purpose: agent sessions run with the CLI's full permissions)
  rmSync(join(polDir, "policy.json"), { force: true });
  ok((await rpc("agent.poll", { run: "deadbeef" })).status === 422, "poll of unknown run fails cleanly");

  // ---- agent chat: threads, streaming, tool calls, images in and out, stop, delete (against a fake claude with the real stream format) ----
  const polDirC = polDir;
  writeFileSync(join(polDirC, "policy.json"), JSON.stringify({ agents: { enabled: true } }));
  const PNGC = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const detC = (await rpc("agents.detect")).data.result as any[];
  ok(detC.find((x) => x.id === "claude-code")?.installed === true, "the fake claude is detected on this device");
  ok(detC.every((x) => x.enabled === true), "agents.detect reports that the device owner has enabled agent sessions");
  const pollC = async (thread: string, rev = 0) => (await rpc("chat.thread", { thread, rev })).data.result;
  const waitC = async (thread: string, pred: (r: any) => boolean, ms = 12000) => { const t0 = Date.now(); let r: any; while (Date.now() - t0 < ms) { r = await pollC(thread); if (pred(r)) return r; await Bun.sleep(250); } return r; };
  const lastTurnC = (r: any) => r.turns[r.turns.length - 1];
  ok((await rpc("chat.send", { ws, agent: "claude-code", prompt: "x", thread: "nothex" })).status === 400, "chat.send rejects a malformed thread id");
  ok((await rpc("chat.send", { ws, agent: "claude-code", prompt: "x", mentions: ["../escape"] })).status === 400, "chat.send rejects a path-traversal mention");
  ok((await rpc("chat.send", { ws, agent: "claude-code", prompt: "x", images: ["../../etc/passwd"] })).status === 400, "chat.send rejects a malformed image id");
  const c1C = await rpc("chat.send", { ws, agent: "claude-code", prompt: "hello thread", mentions: ["a.txt"] });
  const thC = c1C.data.result.id as string;
  ok(c1C.status === 200 && /^[0-9a-f]{16}$/.test(thC) && c1C.data.result.running === true && c1C.data.result.title === "hello thread", "chat.send starts a thread and returns at once");
  const snapsC: string[] = [];
  for (let i = 0; i < 60; i++) { const r = await pollC(thC); const t = lastTurnC(r); if (t) snapsC.push(JSON.stringify(t.blocks.map((b: any) => b.k + ":" + (b.text ?? b.status ?? "").length))); if (t && t.state !== "running") break; await Bun.sleep(60); }
  const done1C = await pollC(thC); const t1C = done1C.turns[0];
  ok(new Set(snapsC).size >= 3, "the reply streams: the poll sees it grow step by step, not all at once");
  ok(t1C.state === "done" && t1C.blocks.some((b: any) => b.k === "tool" && b.name === "Glob" && b.status === "ok" && b.output === "a.txt"), "tool calls appear as blocks with their result");
  const txt1C = t1C.blocks.filter((b: any) => b.k === "text").map((b: any) => b.text).join("\n");
  ok(/Looking at the files\./.test(txt1C) && /preamble:yes prompt:hello thread/.test(txt1C) && txt1C.includes("doroko-image:pixel.png"), "text is assembled, the image instruction reaches the agent, and image links survive");
  ok(/resumed:no/.test(txt1C), "the first turn does not resume anything");
  ok(t1C.usage?.input === 1200 && t1C.usage?.output === 340 && Math.abs((t1C.usage?.cost ?? 0) - 0.0123) < 1e-9, "what the agent reports using (tokens, cost) is kept on the reply");
  const onlyC = await rpc("chat.thread", { thread: thC, rev: done1C.rev });
  ok(onlyC.data.result.turns.length === 0 && onlyC.data.result.rev === done1C.rev, "polling with the current revision returns no turns (cheap)");
  const c2C = await rpc("chat.send", { ws, agent: "claude-code", prompt: "second message", thread: thC });
  ok(c2C.status === 200 && c2C.data.result.id === thC, "a follow-up goes to the same thread");
  const d2C = await waitC(thC, (r) => r.turns.length > 0 && r.thread.turns === 2 && lastTurnC(r).state !== "running");
  ok(/resumed:fa4e0000-0000-4000-8000-000000000001/.test(JSON.stringify(d2C.turns.find((t: any) => t.prompt === "second message").blocks)), "the follow-up resumes the agent's own session");
  const lstC = (await rpc("chat.threads", { ws })).data.result as any[];
  ok(lstC.some((x) => x.id === thC && x.turns === 2 && x.running === false), "chat.threads lists the thread with its turn count");
  ok(((await rpc("chat.threads", { ws: "nope" })).data.result as any[] ?? []).length === 0 || (await rpc("chat.threads", { ws: "nope" })).status !== 200, "threads of another workspace are not listed here");
  ok(existsSync(join(polDirC, "agent-threads", thC + ".json")), "threads are saved on the device");
  writeFileSync(join(repo, ".env"), "SECRET=1\n");
  const secC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "x", mentions: [".env"] });
  ok(secC.status === 422 && /protected|secret/.test(secC.data.error), "a secret file cannot be tagged into a prompt");
  rmSync(join(repo, ".env"), { force: true });
  // images the person attaches: chunked upload, real image checks, handed to the agent
  const upC = (id: string, seq: number, total: number, data: string) => rpc("chat.upload", { upload: id, seq, total, data });
  const halfC = Math.floor(PNGC.length / 2 / 4) * 4;
  ok((await upC("0123456789abcdef", 0, 2, PNGC.slice(0, halfC))).data.result.done === false, "an upload arrives in chunks");
  const finC = await upC("0123456789abcdef", 1, 2, PNGC.slice(halfC));
  ok(finC.data.result.done === true && finC.data.result.mime === "image/png", "the last chunk completes it and the type is detected from the bytes");
  ok((await upC("1111111111111111", 0, 1, Buffer.from("this is not an image at all").toString("base64"))).status === 422, "bytes that are not an image are refused, whatever the name");
  ok((await rpc("chat.upload", { upload: "2222222222222222", seq: 5, total: 2, data: "AAAA" })).status === 400, "an out-of-range chunk is rejected");
  ok((await rpc("chat.upload", { upload: "3333333333333333", seq: 0, total: 1, data: "x".repeat(13 * 1024) })).status === 400, "oversized chunks are rejected");
  const ciC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "look at this", images: ["0123456789abcdef"] });
  const diC = await waitC(ciC.data.result.id, (r) => r.turns.length > 0 && lastTurnC(r).state !== "running");
  ok(lastTurnC(diC).attachments.length === 1 && /images:1/.test(JSON.stringify(lastTurnC(diC).blocks)), "an attached image reaches the agent and is recorded on the turn");
  // uploads that never get attached are cleaned up after an hour; attached ones stay
  const orphanPath = join(polDirC, "agent-uploads", "feedfacefeedface.png");
  ok((await upC("feedfacefeedface", 0, 1, PNGC)).data.result.done === true && existsSync(orphanPath), "(an image is uploaded and never attached)");
  const old = new Date(Date.now() - 2 * 3600_000); utimesSync(orphanPath, old, old); utimesSync(join(polDirC, "agent-uploads", "0123456789abcdef.png"), old, old);
  ok((await upC("beadbeadbeadbead", 0, 1, PNGC)).data.result.done === true && !existsSync(orphanPath) && existsSync(join(polDirC, "agent-uploads", "0123456789abcdef.png")), "an unattached upload older than an hour is removed, an attached one is kept");
  const imgBack = await rpc("chat.image", { id: "0123456789abcdef" });
  ok(imgBack.status === 200 && imgBack.data.result.mime === "image/png" && imgBack.data.result.data === PNGC, "an image attached earlier can be fetched again for display");
  ok((await rpc("chat.image", { id: "aaaaaaaaaaaaaaaa" })).status === 422 && (await rpc("chat.image", { id: "../../x" })).status === 400, "only images that belong to a conversation are served");
  ok((await rpc("chat.send", { ws, agent: "claude-code", prompt: "again", images: ["9999999999999999"] })).status === 422, "an image id that was never uploaded is refused");
  // stop, busyC, failure
  const csC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "SLOW please" });
  const tsC = csC.data.result.id as string;
  await waitC(tsC, (r) => r.turns.length > 0 && lastTurnC(r).blocks.some((b: any) => b.k === "tool" && b.status === "ok"));
  const busyC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "second while busy", thread: tsC });
  ok(busyC.status === 422 && /still answering|agent is busy/.test(busyC.data.error), "a thread answers one message at a time");
  ok((await rpc("chat.stop", { thread: tsC })).status === 200, "chat.stop is accepted");
  const stoppedC = await waitC(tsC, (r) => lastTurnC(r)?.state !== "running");
  ok(lastTurnC(stoppedC).state === "stopped" && stoppedC.thread.running === false, "a stoppedC turn is marked stoppedC and kept");
  const cfC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "FAIL now" });
  const dfC = await waitC(cfC.data.result.id, (r) => r.turns.length > 0 && lastTurnC(r).state !== "running");
  ok(lastTurnC(dfC).state === "error" && lastTurnC(dfC).blocks.some((b: any) => b.k === "error" && /simulated failure/.test(b.text)), "a failing turn shows the agent's error");
  // live: a dashboard watching this workspace is told when a chat reply changes (so it need not poll)
  const evSockC = new WebSocket(B.replace("http", "ws") + "/ws/dashboard", { headers: { origin: B, cookie } } as any);
  const evMsgsC: any[] = [];
  evSockC.onmessage = (e) => { try { evMsgsC.push(JSON.parse(String(e.data))); } catch { /* ignore */ } };
  await new Promise<void>((r) => { evSockC.onopen = () => r(); evSockC.onerror = () => r(); });
  evSockC.send(JSON.stringify({ t: "sub", items: [{ dev: devId, ws }] }));
  await Bun.sleep(900);
  const ceC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "events please" });
  await waitC(ceC.data.result.id, (r) => r.turns.length > 0 && lastTurnC(r).state !== "running");
  await Bun.sleep(600);
  ok(evMsgsC.some((m) => m.t === "changed" && m.ws === ws && m.ev === "chat") && evMsgsC.filter((m) => m.ev === "chat").length < 40, "a chat reply sends the watching dashboard a few 'chat changed' hints (coalesced, not one per word)");
  evSockC.close();

  // ---- the agent bridge: tools the person defines, a question the agent waits on, notifications into the inbox, schedules ----
  const echoCmd = [process.execPath, "-e", "console.log('echo:'+JSON.parse(require('fs').readFileSync(0,'utf8')).msg)"];
  const tsv = await rpc("tools.save", { kind: "script", name: "e2e_echo", description: "echo", command: echoCmd, params: [{ name: "msg", type: "string", description: "", required: true }] });
  ok(tsv.status === 200 && /^[0-9a-f]{16}$/.test(tsv.data.result.id), "a script tool can be added through the API");
  const hsv = await rpc("tools.save", { kind: "http", name: "e2e_hook", url: "https://example.invalid/hook", headers: [{ name: "Authorization", value: "Bearer e2e-secret-value" }] });
  const tlist = await rpc("tools.list");
  ok(hsv.status === 200 && !JSON.stringify(tlist.data.result).includes("e2e-secret-value") && tlist.data.result.find((t: any) => t.name === "e2e_hook")?.headerNames?.[0] === "Authorization", "secret header values never come back to the dashboard");
  ok(!readFileSync(join(polDirC, "daemon.log"), "utf8").includes("e2e-secret-value") && !serverLog.includes("e2e-secret-value"), "nor into any log");
  ok((await rpc("tools.save", { kind: "http", name: "bad", url: "http://example.com/x" })).status === 400 && (await rpc("tools.save", { kind: "script", name: "doroko_x", command: ["ls"] })).status === 400, "plain-http URLs and reserved names are refused");
  const trun = await rpc("tools.run", { ws, id: tsv.data.result.id, input: { msg: "test" } });
  ok(trun.status === 200 && trun.data.result.ok === true && trun.data.result.output.trim() === "echo:test", "a tool can be tested from the dashboard");
  const brC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "BRIDGE please" });
  const brT = brC.data.result.id as string;
  const asked = await waitC(brT, (r) => r.turns.length > 0 && lastTurnC(r).blocks.some((b: any) => b.k === "ask" && b.state === "waiting"));
  const askB = lastTurnC(asked).blocks.find((b: any) => b.k === "ask");
  ok(askB?.question === "Pick a color" && askB.options.join() === "red,blue", "the agent's question appears in the reply with its options");
  ok(lastTurnC(asked).blocks.some((b: any) => b.k === "notice" && b.title === "Halfway there" && b.level === "success") && lastTurnC(asked).blocks.some((b: any) => b.k === "progress" && b.max === 2), "its notification and progress bar appear too");
  ok(((await rpc("chat.threads", { ws })).data.result as any[]).find((x) => x.id === brT)?.waiting === true, "the conversation list shows it is waiting for an answer");
  const inbox1 = await call("/api/inbox");
  ok(inbox1.status === 200 && inbox1.data.items.some((i: any) => i.kind === "ask" && i.thread === brT && i.dev === devId) && inbox1.data.items.some((i: any) => i.kind === "notify" && i.title === "Halfway there") && inbox1.data.unread >= 2, "the question and the notification reach the server inbox");
  ok((await rpc("chat.answer", { thread: brT, ask: "nothex", answer: "x" })).status === 400 && (await rpc("chat.answer", { thread: brT, ask: askB.id, answer: "green" })).status === 422, "malformed answers and answers outside the options are refused");
  ok((await rpc("chat.answer", { thread: brT, ask: askB.id, answer: "blue" })).status === 200, "the person answers from the dashboard");
  const brDone = await waitC(brT, (r) => r.turns.length > 0 && lastTurnC(r).state !== "running", 20000);
  const brTxt = lastTurnC(brDone).blocks.filter((b: any) => b.k === "text").map((b: any) => b.text).join("");
  ok(/bridge:answer=blue/.test(brTxt), "the agent receives the answer and continues", brTxt.slice(0, 300));
  ok(/tool=echo:hi/.test(brTxt), "the agent calls the person's tool through the bridge", brTxt.slice(0, 300));
  ok(/mcp=yes/.test(brTxt) && /guide=yes/.test(brTxt), "claude gets the MCP config and the bridge instructions", brTxt.slice(0, 300));
  ok(lastTurnC(brDone).blocks.find((b: any) => b.k === "ask")?.state === "answered" && !lastTurnC(brDone).blocks.some((b: any) => b.k === "progress"), "the answered question is kept; the progress bar goes when the reply ends");
  ok(!existsSync(join(polDirC, "bridge")) || readdirSync(join(polDirC, "bridge")).length === 0, "the per-reply MCP config file is removed afterwards");
  ok((await call("/api/inbox/read", "POST", {})).status === 200 && (await call("/api/inbox")).data.unread === 0, "the inbox can be marked read");

  // ---- end-to-end encrypted channels: an agent runs a command on ANOTHER device through the real server; the server never sees it ----
  const peerBox = await enrollHome("home-peerbox");
  await call(`/api/devices/${peerBox.id}`, "PATCH", { name: "peer-box" });
  const peerCfgDir = dirname(cfgOf(peerBox.env));
  writeFileSync(join(peerCfgDir, "policy.json"), JSON.stringify({ agents: { remoteShell: true } })); // that device's owner says yes to commands (and only commands), locally
  const startPeer = async () => {
    const proc = Bun.spawn([process.execPath, "daemon/main.ts", "run"], { cwd: root, env: peerBox.env as any, stdout: "ignore", stderr: "ignore" });
    procs.push(proc);
    for (let i = 0; i < 80; i++) { if (((await call("/api/devices")).data as any[]).find((x) => x.id === peerBox.id)?.online) break; await Bun.sleep(150); }
    return proc;
  };
  let peerProc = await startPeer();
  const fpOf = async () => ((await call("/api/devices")).data as any[]).find((x) => x.id === peerBox.id)?.fingerprint as string | undefined;
  const fp1 = await fpOf();
  ok(!!fp1 && cliAs(peerBox.env, "fingerprint").stdout.toString().includes(fp1), "a device reports its public key at connect, and its own `doroko fingerprint` shows the same fingerprint the dashboard lists");
  // one run: an agent asks to run a command on peer-box; the person answers; what the agent got back
  const peerRun = async (answer: "Allow" | null) => {
    const sent = await rpc("chat.send", { ws, agent: "claude-code", prompt: "PEERSHELL peer-box MARKER" });
    const th = sent.data.result.id as string;
    let question = "";
    const first = await waitC(th, (r) => r.turns.length > 0 && (lastTurnC(r).state !== "running" || lastTurnC(r).blocks.some((b: any) => b.k === "ask" && b.state === "waiting")), 30_000);
    const a = lastTurnC(first).blocks.find((b: any) => b.k === "ask" && b.state === "waiting");
    if (a) { question = a.question; if (answer) await rpc("chat.answer", { thread: th, ask: a.id, answer }); }
    const done = await waitC(th, (r) => r.turns.length > 0 && lastTurnC(r).state !== "running", 40_000);
    return { question, text: lastTurnC(done).blocks.filter((b: any) => b.k === "text").map((b: any) => b.text).join("") };
  };
  const r1 = await peerRun("Allow");
  ok(/run this command on "peer-box"/.test(r1.question) && r1.question.includes("echo peer-e2e-leakcheck") && /End-to-end encrypted/.test(r1.question) && r1.question.includes(fp1 ?? "?") && /FIRST TIME with this device/.test(r1.question), "the person is shown the exact command, where it runs and the device's key fingerprint (first contact says how to check it)", r1.question.slice(0, 300));
  ok(/peershell:200/.test(r1.text) && /exit code 0/.test(r1.text) && /peer-e2e-leakcheck/.test(r1.text), "after the person approves, the command runs on the other device and its output comes back", r1.text.slice(0, 400));
  const dataText = (() => { let all = ""; for (const f of readdirSync(data)) { try { all += readFileSync(join(data, f)).toString("latin1"); } catch {} } return all + serverLog; })();
  ok(dataText.includes("peer-box") && !dataText.includes("peer-e2e-leakcheck"), "the server (database, logs, everything it stored) never saw the command or its output");
  const inbox2 = JSON.stringify((await call("/api/inbox")).data);
  ok(/encrypted channel/.test(inbox2) && !inbox2.includes("leakcheck"), "the approval notification that passes through the server says nothing about the command");
  ok(((db.query("SELECT detail FROM audit WHERE event = 'peer_channel_opened'").all() as any[]).map((x) => x.detail)).some((d) => /opened an encrypted channel to peer-box/.test(d)), "the account's audit log records that a channel was opened, not what went through it");
  ok(readFileSync(join(peerCfgDir, "remote-commands.log"), "utf8").includes("peer-e2e-leakcheck") && !readFileSync(join(peerCfgDir, "daemon.log"), "utf8").includes("leakcheck"), "the device that ran it keeps the command in a local-only record, not in the log it ships to the server");
  ok(/peer-box\s+\S+/.test(cliAs(dEnv, "peers").stdout.toString()), "the sending device remembered the other device's key");
  // a second use: the key is remembered, so it is no longer a first contact
  const r2 = await peerRun("Allow");
  ok(/peershell:200/.test(r2.text) && !/FIRST TIME/.test(r2.question), "the next time it is not a first contact");
  // the other device's key changes (reinstalled / reset): the sender refuses before anyone is asked
  peerProc.kill(); await peerProc.exited;
  rmSync(join(peerCfgDir, "identity.json"));
  peerProc = await startPeer();
  ok((await fpOf()) !== fp1, "the new key reaches the server at the next connect");
  const r3 = await peerRun(null);
  ok(r3.question === "" && /peershell:400/.test(r3.text) && /not the one this device remembers/.test(r3.text), "a device whose key changed is refused (nobody is asked, nothing is sent)", r3.text.slice(0, 300));
  ok(((db.query("SELECT detail FROM audit WHERE event = 'device_key_changed'").all() as any[]).length) >= 1, "and the account's audit log records the key change");
  // the owner confirms it on purpose, and it works again as a first contact
  ok(/forgot 1/.test(cliAs(dEnv, "peers", "forget", "peer-box").stdout.toString()), "doroko peers forget makes the sender learn the new key");
  const r4 = await peerRun("Allow");
  ok(/peershell:200/.test(r4.text) && /FIRST TIME/.test(r4.question), "and it works again, as a first contact");
  // ---- port tunnels: a web service on peer-box opened on a local port here, end to end encrypted, through the real server ----
  const bigBody = randomBytes(3_000_000);
  const web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => {
    const u = new URL(req.url);
    if (u.pathname === "/big") return new Response(bigBody);
    return new Response(["tunnel", "e2e", "leakcheck", "body"].join("-") + " you asked for " + u.pathname + " with " + (req.headers.get("x-secret") ?? ""));
  } });
  const tunnelLocal = await (async () => { const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() {}, data() {}, close() {}, error() {} } }); const p = l.port; l.stop(true); return p; })();
  ok(/exposed 127\.0\.0\.1:/.test(cliAs(peerBox.env, "expose", String(web.port)).stdout.toString()), "doroko expose lets the other device reach a port on this one");
  ok(/tunnel added: localhost:/.test(cliAs(dEnv, "tunnel", "add", "peer-box", String(web.port), String(tunnelLocal)).stdout.toString()), "doroko tunnel add opens a local port that leads to it");
  const viaTunnel = async (path: string, init: RequestInit = {}) => { const t0 = Date.now(); for (;;) { try { return await fetch(`http://127.0.0.1:${tunnelLocal}${path}`, { ...init, signal: AbortSignal.timeout(15_000) }); } catch (e) { if (Date.now() - t0 > 20_000) throw e; await Bun.sleep(300); } } };
  const page = await (await viaTunnel("/tunnel-e2e-path", { headers: { "x-secret": "hunter2-header" } })).text();
  ok(page === "tunnel-e2e-leakcheck-body you asked for /tunnel-e2e-path with hunter2-header", "a normal HTTP request to the local port is answered by the service on the other device", page.slice(0, 200));
  const bigViaTunnel = Buffer.from(await (await viaTunnel("/big")).arrayBuffer());
  ok(bigViaTunnel.equals(bigBody), "a 3 MB response arrives byte for byte");
  const tunnelData = (() => { let all = ""; for (const f of readdirSync(data)) { try { all += readFileSync(join(data, f)).toString("latin1"); } catch {} } return all + serverLog; })();
  ok(!tunnelData.includes("tunnel-e2e-path") && !tunnelData.includes("leakcheck-body") && !tunnelData.includes("hunter2-header") && !tunnelData.includes(bigBody.subarray(1000, 1040).toString("latin1")), "the server never saw the request, the headers or the response (database, logs, everything it stored)");
  ok(/localhost:\d+\s+->\s+peer-box:\d+\s+listening/.test(cliAs(dEnv, "tunnel", "list").stdout.toString()), "doroko tunnel list shows it listening");
  // what the dashboard shows: the tunnel opened here, and the port exposed on the other device
  const devRpc = async (dev: string, method: string, params: any = {}) => (await call(`/api/devices/${dev}/rpc`, "POST", { method, params })).data.result;
  const stHere = await devRpc(devId, "tunnel.status"), stThere = await devRpc(peerBox.id, "tunnel.status");
  ok(stHere?.opened?.some((x: any) => x.local === tunnelLocal && x.remote === web.port && x.device === "peer-box" && x.state === "listening"), "the dashboard lists the tunnel opened on this device", JSON.stringify(stHere));
  ok(stThere?.exposed?.includes(web.port) && Array.isArray(stThere.inbound), "and the port the other device exposes", JSON.stringify(stThere));
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("not exposed") });
  cliAs(dEnv, "tunnel", "add", "peer-box", String(other.port), String(tunnelLocal + 1 < 65535 ? tunnelLocal + 1 : tunnelLocal - 1));
  const otherLocal = tunnelLocal + 1 < 65535 ? tunnelLocal + 1 : tunnelLocal - 1;
  await Bun.sleep(2600);
  let leaked = "";
  try { leaked = await (await fetch(`http://127.0.0.1:${otherLocal}/`, { signal: AbortSignal.timeout(8000) })).text(); } catch { /* refused: expected */ }
  ok(leaked !== "not exposed", "a port that was not exposed on that device cannot be reached");
  cliAs(peerBox.env, "unexpose", String(web.port));
  await Bun.sleep(2600); // the device re-checks its exposed ports every second: connections already open through it end too
  let afterUnexpose = "";
  try { afterUnexpose = await (await fetch(`http://127.0.0.1:${tunnelLocal}/tunnel-e2e-path`, { signal: AbortSignal.timeout(8000) })).text(); } catch { /* refused: expected */ }
  ok(!afterUnexpose.includes("leakcheck"), "unexposing the port cuts the tunnel (open connections end, new ones are refused)");
  ok((await devRpc(devId, "tunnel.kill", { local: otherLocal }))?.local === otherLocal && !/localhost:\d+\s+->\s+peer-box:/.test(cliAs(dEnv, "tunnel", "list").stdout.toString().split("\n").filter((l: string) => l.includes(String(otherLocal))).join("")), "the dashboard can close one tunnel");
  ok((await devRpc(devId, "tunnel.killAll"))?.opened === 1 && /No tunnels/.test(cliAs(dEnv, "tunnel", "list").stdout.toString()), "and close them all");
  ok((await call(`/api/devices/${devId}/rpc`, "POST", { method: "tunnel.kill", params: { local: "x" } })).status === 400, "bad requests to close a tunnel are refused");
  await Bun.sleep(2600);
  let stillThere = true;
  try { await fetch(`http://127.0.0.1:${tunnelLocal}/`, { signal: AbortSignal.timeout(3000) }); } catch { stillThere = false; }
  ok(!stillThere, "and the local port stops listening");
  web.stop(true); other.stop(true);
  peerProc.kill(); await peerProc.exited;
  await call(`/api/devices/${peerBox.id}`, "DELETE");

  // ---- the account calendar: due tasks go through the agent's queue to the device, with shared context; agents plan too ----
  const calOf = async () => (await call("/api/calendar")).data as { events: any[]; jobs: any[] };
  const waitJob = async (pred: (j: any) => boolean, ms = 25_000) => { const t0 = Date.now(); let j: any; while (Date.now() - t0 < ms) { j = (await calOf()).jobs.find(pred); if (j) return j; await Bun.sleep(250); } return null; };
  const planned = (await calOf()).events.find((e) => e.createdBy === "agent");
  ok(planned?.title === "Look again" && planned.target.dev === devId && planned.target.thread === brT && planned.every === 60 && /calendar=ok/.test(brTxt), "an agent plans its own follow-up on the account calendar, for this device and conversation", brTxt.slice(0, 300));
  ok((await call(`/api/calendar/${planned?.id}`, "DELETE")).status === 200, "and the person can delete it");
  await rpc("chat.rename", { thread: brT, title: "Color talk" }); // the fake agent acts on words in its prompt, and the title is in the briefing
  const task = { title: "Nightly", prompt: "calendar task", at: Date.now() - 1000, target: { dev: devId, ws, agent: "claude-code" }, context: { dev: devId, thread: brT } };
  ok((await call("/api/calendar", "POST", { ...task, every: 1 })).status === 400 && (await call("/api/calendar", "POST", { ...task, target: { ...task.target, dev: "nope" } })).status === 404, "bad intervals and devices that are not yours are refused");
  const evc = await call("/api/calendar", "POST", task);
  ok(evc.status === 200 && evc.data.context?.title === "Color talk" && !JSON.stringify(await calOf()).includes("Pick a color"), "a task takes a conversation as context; its transcript is never listed", JSON.stringify(evc.data));
  const jobD = await waitJob((j) => j.eventId === evc.data.id && j.state === "done");
  const jobTurn = jobD ? lastTurnC(await pollC(jobD.thread)) : null;
  const jobTxt = JSON.stringify(jobTurn?.blocks ?? "");
  ok(jobTurn?.via === "queue" && jobTurn.prompt === "calendar task" && jobTurn.state === "done", "the due task is delivered to the agent, runs, and the device reports the end");
  ok(/shared the conversation .{1,3}Color talk/.test(jobTxt) && /context:has-question/.test(jobTxt), "the agent is pointed at the shared transcript and can read it", jobTxt.slice(0, 400));
  const slowC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "SLOW hold the agent" });
  const ev2 = await call("/api/calendar", "POST", { ...task, title: "Waits", prompt: "after the slow one", at: Date.now() - 1000, context: undefined });
  const held = await waitJob((j) => j.eventId === ev2.data.id && j.state === "waiting");
  ok(held?.lastError === "agent busy" && held.attempts === 0, "a task waits in the queue while the agent is busy");
  const lanes = (await call("/api/queue")).data as any[];
  ok(lanes.length === 1 && lanes[0].busy?.mode === "chat" && lanes[0].agent === "claude-code", "the queue view says what the agent is busy with");
  await rpc("chat.stop", { thread: slowC.data.result.id });
  await Bun.sleep(800);
  ok((await call(`/api/queue/${held?.id}/top`, "POST", {})).status === 200 && !!(await waitJob((j) => j.id === held?.id && j.state === "done")), "and runs once it is free");

  // ---- handover: the conversation moves to another agent with its history ----
  const hoC = await call("/api/handover", "POST", { from: { dev: devId, thread: brT }, to: { dev: devId, ws, agent: "claude-code" }, note: "finish it please" });
  ok(hoC.status === 200 && hoC.data.thread !== brT && hoC.data.sourceMarked === true, "a conversation can be handed over", JSON.stringify(hoC.data));
  const hoT = await waitC(hoC.data.thread, (r) => r.turns.length === 2 && lastTurnC(r).state !== "running", 25_000);
  ok(hoT.turns[0].imported === true && hoT.turns[0].prompt === "BRIDGE please" && hoT.turns[0].blocks.some((b: any) => b.k === "ask" && b.answer === "blue") && hoT.thread.from?.agent === "Claude Code", "its history arrives with it");
  const hoTxt = JSON.stringify(lastTurnC(hoT).blocks);
  ok(lastTurnC(hoT).via === "handover" && lastTurnC(hoT).prompt === "finish it please" && /resumed:no/.test(hoTxt) && /You are taking over this conversation from Claude Code/.test(hoTxt) && /context:has-question/.test(hoTxt), "the new agent is briefed and reads the full transcript", hoTxt.slice(0, 500));
  const oldSend = await rpc("chat.send", { ws, agent: "claude-code", prompt: "still there?", thread: brT });
  ok(oldSend.status === 422 && /handed over/.test(oldSend.data.error) && ((await rpc("chat.threads", { ws })).data.result as any[]).find((x) => x.id === brT)?.handedOver?.thread === hoC.data.thread, "the old conversation is kept, read-only, and points to the new one");
  ok((await call("/api/handover", "POST", { from: { dev: devId, thread: brT }, to: { dev: devId, ws, agent: "claude-code" } })).status === 409, "it cannot be handed over twice");
  cli("readonly", "on");
  ok((await rpc("tools.save", { kind: "skill", name: "ro", content: "x" })).status === 422 && (await rpc("tools.list")).status === 200, "read-only mode blocks changing tools but still lists them");
  cli("readonly", "off");
  for (const t of (await rpc("tools.list")).data.result as any[]) await rpc("tools.delete", { id: t.id });
  ok(((await rpc("tools.list")).data.result as any[]).length === 0, "tools can be deleted");
  ok((await call("/api/inbox", "DELETE")).status === 200 && (await call("/api/inbox")).data.items.length === 0, "the inbox can be cleared");

  // ---- steering: a message sent while the agent is answering stops that reply and redirects the agent ----
  ok((await rpc("chat.send", { ws, agent: "claude-code", prompt: "x", steer: true })).status === 400, "steering needs the conversation it redirects");
  const stC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "SLOW then steer" });
  const stT = stC.data.result.id as string;
  await waitC(stT, (r) => r.turns.length > 0 && lastTurnC(r).blocks.some((b: any) => b.k === "tool"));
  const t0 = Date.now();
  const stR = await rpc("chat.send", { ws, agent: "claude-code", prompt: "go left instead", thread: stT, steer: true });
  ok(stR.status === 200 && stR.data.result.running === true && Date.now() - t0 < 9000, "a steer is accepted while the agent is answering, without waiting for it to finish", JSON.stringify(stR.data));
  const stDone = await waitC(stT, (r) => r.turns.length === 2 && lastTurnC(r).state !== "running", 20000);
  const [oldT, newT] = stDone.turns;
  ok(oldT.state === "stopped" && oldT.interrupted === "steer" && oldT.blocks.some((b: any) => b.k === "tool"), "the interrupted reply is kept, marked as redirected");
  const newTxt = newT.blocks.filter((b: any) => b.k === "text").map((b: any) => b.text).join("");
  ok(newT.via === "steer" && newT.prompt === "go left instead" && newT.state === "done", "the steering message starts the next reply and shows as typed");
  ok(/resumed:fa4e0000/.test(newTxt) && /prompt:\[The user interrupted your previous reply/.test(newTxt), "the agent resumes its own session and is told it was redirected", newTxt.slice(0, 300));
  const plain = await rpc("chat.send", { ws, agent: "claude-code", prompt: "after", thread: stT, steer: true });
  const plainDone = await waitC(stT, (r) => r.turns.length === 3 && lastTurnC(r).state !== "running");
  ok(plain.status === 200 && !lastTurnC(plainDone).via && !/interrupted/.test(JSON.stringify(lastTurnC(plainDone).blocks)), "steering a conversation that is not answering is an ordinary message");
  // rename
  ok((await rpc("chat.rename", { thread: thC, title: "A better name" })).data.result.title === "A better name" && ((await rpc("chat.threads", { ws })).data.result as any[]).find((x) => x.id === thC).title === "A better name", "a conversation can be renamed");
  ok((await rpc("chat.rename", { thread: thC, title: "   " })).status === 400 && (await rpc("chat.rename", { thread: thC, title: "x".repeat(81) })).status === 400 && (await rpc("chat.rename", { thread: thC, title: "bad\u0007title" })).status === 400, "empty, over-long and control-character titles are refused");
  ok((await rpc("chat.rename", { thread: "0000000000000000", title: "x" })).status === 422, "renaming a thread that does not exist fails cleanly");
  // delete
  ok((await rpc("chat.delete", { thread: thC })).status === 200, "a thread can be deleted");
  ok(!((await rpc("chat.threads", { ws })).data.result as any[]).some((x) => x.id === thC) && (await rpc("chat.thread", { thread: thC, rev: 0 })).status === 422, "a deleted thread is gone from the list and cannot be read");
  ok(!existsSync(join(polDirC, "agent-threads", thC + ".json")), "its saved file is removed too");
  await Bun.sleep(300);
  ok(existsSync(join(polDirC, "agent-uploads", "0123456789abcdef.png")), "deleting one conversation leaves the images of other conversations alone");
  // modes
  cli("readonly", "on");
  const roC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "x" });
  ok(roC.status === 422 && /read-only/.test(roC.data.error) && (await rpc("chat.threads", { ws })).status === 200, "read-only mode blocks new chats but still lets you read them");
  cli("readonly", "off");
  rmSync(join(polDirC, "policy.json"), { force: true });
  const offC = await rpc("chat.send", { ws, agent: "claude-code", prompt: "x" });
  ok(offC.status === 422 && /disabled/.test(offC.data.error), "chats are refused unless the device owner enabled agents");
  await Bun.sleep(700); // the device re-reads its policy file at most every half second
  ok(((await rpc("agents.detect")).data.result as any[]).every((x) => x.enabled === false), "agents.detect reports that sessions are switched off, so the dashboard can say so up front");
  const gr = (await rpc("git.grep", { ws, q: "THREE" })).data.result;
  ok(gr.hits.some((h: any) => h.path === "a.txt" && h.line === 3), "content search finds text case-insensitively");
  const gd = await rpc("git.grep", { ws, q: "--open-files-in-pager=calc" });
  ok(gd.status === 200 && gd.data.result.hits.length === 0, "search term starting with dashes is treated as text, not an option");
  ok((await rpc("git.grep", { ws, q: "x" })).status === 400, "too-short search rejected");
  mkdirSync(join(repo, "many"), { recursive: true });
  for (let i = 0; i < 2100; i++) writeFileSync(join(repo, "many", `f${String(i).padStart(4, "0")}.txt`), "x");
  const big = (await rpc("fs.tree", { ws, path: "many" })).data.result;
  ok(big.entries.length === 2000 && big.total === 2100 && big.entries[0].size === 1, "a huge folder is cut at 2000 entries and the real total is reported");
  rmSync(join(repo, "many"), { recursive: true, force: true });
  writeFileSync(join(repo, "fresh-untracked.txt"), "UNTRACKEDNEEDLE here\n");
  writeFileSync(join(repo, "ignored-by-exclude.log"), "UNTRACKEDNEEDLE ignored\n");
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "info", "exclude"), "ignored-by-exclude.log\n");
  const gu = (await rpc("git.grep", { ws, q: "UNTRACKEDNEEDLE" })).data.result.hits.map((h: any) => h.path);
  ok(gu.includes("fresh-untracked.txt") && !gu.includes("ignored-by-exclude.log"), "content search also covers new untracked files but not ignored ones");
  rmSync(join(repo, "fresh-untracked.txt"), { force: true }); rmSync(join(repo, "ignored-by-exclude.log"), { force: true });
  writeFileSync(join(repo, "a.txt"), ["one", "TWO", "three", "four-stash-me", ""].join(String.fromCharCode(10)));
  ok((await rpc("git.stash", { ws, action: "push" })).status === 200, "stash push");
  ok(!(await rpc("git.status", { ws })).data.result.entries.some((e: any) => e.path === "a.txt"), "stash cleans tracked changes");
  ok((await rpc("git.stash", { ws, action: "count" })).data.result.count === 1, "stash count");
  ok((await rpc("git.stash", { ws, action: "pop" })).status === 200, "stash pop");
  ok((await rpc("git.diff", { ws, mode: "working", path: "a.txt" })).data.result.diff.includes("four-stash-me"), "stash pop restores changes");
  ok((await rpc("git.stash", { ws, action: "drop" })).status === 400, "unknown stash action rejected");
  const lg = (await rpc("git.log", { ws, limit: 5 })).data.result;
  ok(lg[0].subject === "second commit" && lg.length === 2, "log");
  const cd = (await rpc("git.diff", { ws, mode: "commit", commit: lg[0].hash })).data.result.diff;
  ok(cd.includes("+three"), "commit diff");
  ok((await rpc("git.branch.create", { ws, name: "feature/x" })).status === 200, "create branch");
  ok((await rpc("git.branches", { ws })).data.result.some((b: any) => b.name === "feature/x" && b.current), "branch list");
  ok((await rpc("git.checkout", { ws, branch: "main" })).status === 200, "checkout");
  writeFileSync(join(repo, "a.txt"), "scribble\n");
  ok((await rpc("git.discard", { ws, paths: ["a.txt"] })).status === 200, "discard unstaged changes");
  ok((await Bun.file(join(repo, "a.txt")).text()).includes("three"), "discard restored the committed content");
  ok((await rpc("git.discard", { ws, paths: ["../x"] })).status === 400, "discard validates paths");

  // ---- files ----
  const tr = (await rpc("fs.tree", { ws, path: "" })).data.result.entries.map((e: any) => e.name);
  ok(tr.includes("a.txt") && !tr.includes(".env") && !tr.includes(".git") && !tr.includes("secret.pem"), "tree hides .git and secrets");
  ok((await rpc("fs.read", { ws, path: "a.txt" })).data.result.content.includes("three"), "read file");
  ok((await rpc("fs.read", { ws, path: ".env" })).status === 422, "cannot read .env");
  const fd = (await rpc("fs.find", { ws, q: "A.TXT" })).data.result;
  ok(fd.results.includes("a.txt"), "file search finds files (case-insensitive)");
  ok(!(await rpc("fs.find", { ws, q: "env" })).data.result.results.some((p: string) => p.includes(".env")), "file search never returns secret files");
  ok(!(await rpc("fs.find", { ws, q: "config" })).data.result.results.some((p: string) => p.startsWith(".git/")), "file search skips .git");
  {
    mkdirSync(join(repo, "manydir", "inner"), { recursive: true });
    const dd = (await rpc("fs.find", { ws, q: "manydir", dirs: true })).data.result.results as string[];
    ok(dd.includes("manydir/"), "folder search finds folders and marks them with a trailing slash");
    rmSync(join(repo, "manydir"), { recursive: true, force: true });
    ok(!(await rpc("fs.find", { ws, q: "git", dirs: true })).data.result.results.some((p: string) => p.startsWith(".git")), "folder search still skips .git");
    ok((await rpc("fs.find", { ws, q: "a", dirs: "yes" })).status === 400, "the folders option must be a boolean");
  }
  ok((await rpc("fs.read", { ws, path: ".git/config" })).status === 400, "cannot read .git internals");
  // a malicious repo config must be refused
  git("config", "core.fsmonitor", "calc");
  ok((await rpc("git.status", { ws })).status === 422, "repo with dangerous local config refused");
  git("config", "--unset", "core.fsmonitor");

  // ---- account: password, 2FA, sessions ----
  const acc = await call("/api/account");
  ok(acc.status === 200 && acc.data.sessions.length >= 1, "account + sessions");
  ok((await call("/api/account/password", "POST", { current: "wrong", next: "another-long-password" })).status === 403, "password change needs current password");
  const setup = await call("/api/account/totp/setup", "POST", {});
  ok(!!setup.data.secret && setup.data.uri.startsWith("otpauth://"), "totp setup");
  ok((await call("/api/account/totp/enable", "POST", { code: "000000" })).status === 403, "totp enable rejects wrong code");
  const now = Math.floor(Date.now() / 30000);
  const c1 = totp(setup.data.secret, now - 1);
  const tn = await call("/api/account/totp/enable", "POST", { code: c1 });
  ok(tn.status === 200, "totp enable");
  const recovery = tn.data.recoveryCodes;
  const nc = await login();
  ok(nc.status === 401 && nc.data.totp === true, "login now demands a 2FA code");
  ok((await login("000000")).status === 401, "wrong 2FA code rejected");
  ok((await login(c1)).status === 401, "replayed 2FA code rejected");
  const rc: string[] = recovery;
  ok(rc.length === 8 && rc.every((c) => /^[0-9a-f]{6}-[0-9a-f]{6}$/.test(c)), "recovery codes issued on enable");
  ok((await login("ffffff-ffffff")).status === 401, "bogus recovery code rejected");
  ok((await login(rc[0]!)).status === 200, "recovery code logs in");
  ok((await login(rc[0]!)).status === 401, "recovery code is single-use");
  ok((await login(totp(setup.data.secret, now))).status === 200, "login with fresh 2FA code");
  ok((await call("/api/account/totp/disable", "POST", { password: "wrong-password", code: totp(setup.data.secret, now + 1) })).status === 403, "disable 2FA needs the password");
  ok((await call("/api/account/totp/disable", "POST", { password: "correct-horse-battery", code: totp(setup.data.secret, now + 1) })).status === 200, "disable 2FA");
  ok((await login()).status === 200, "login without 2FA after disable");

  // ---- versioning + self-update (real compiled binaries) ----
  const pkgVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string;
  ok(haveBuilds, "built a current and an 'old' daemon binary for the update test");
  if (haveBuilds) {
    const exeName = process.platform === "win32" ? "doroko.exe" : "doroko";
    const hu = join(tmp, "home-upd"); mkdirSync(hu, { recursive: true });
    const uEnv = { ...dEnv, HOME: hu, USERPROFILE: hu, LOCALAPPDATA: join(hu, "AppData", "Local"), XDG_CONFIG_HOME: join(hu, ".config"),
      DOROKO_TASK: "DorokoE2eNoSuchTask", DOROKO_UNSUPERVISED: "1" } as Record<string, string>; // never touches a real service
    const instDir = process.platform === "win32" ? join(uEnv.LOCALAPPDATA!, "Doroko") : process.platform === "darwin" ? join(hu, "Library", "Application Support", "Doroko") : join(uEnv.XDG_CONFIG_HOME!, "doroko");
    const inst = join(instDir, exeName);
    mkdirSync(instDir, { recursive: true });
    await copyRetry(join(tmp, "doroko-old" + (process.platform === "win32" ? ".exe" : "")), inst);
    const run = (...a: string[]) => Bun.spawnSync([inst, ...a], { env: { ...uEnv, DOROKO_TOKEN: "" } as any, cwd: tmp });
    const tokU = /DOROKO_TOKEN='([^']+)'/.exec((await call("/api/enroll", "POST", { platform: "linux" })).data.command)![1]!;
    ok(Bun.spawnSync([inst, "enroll", "--server", B], { env: { ...uEnv, DOROKO_TOKEN: tokU } as any, cwd: tmp }).exitCode === 0, "old daemon enrolls");
    const updDev = async () => ((await call("/api/devices")).data as any[]).find((d) => d.name !== undefined && d.version !== undefined && d.id !== devId && d.id !== undefined);
    const waitDev = async (pred: (d: any) => boolean, ms: number) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const d = await updDev(); if (d && pred(d)) return d; await Bun.sleep(400); } return null; };
    const oldProc = Bun.spawn([inst, "run"], { env: uEnv as any, cwd: tmp, stdout: "ignore", stderr: "ignore" });
    procs.push(oldProc);

    const d0 = await waitDev((d) => d.online && d.version === "0.0.1", 30_000);
    const updId = d0?.id as string;
    const rpcTo = (id: string, method: string, params: any = {}) => call(`/api/devices/${id}/rpc`, "POST", { method, params });
    ok(!!d0, "old daemon connects and reports its version");
    ok(d0?.freshness === "outdated" && d0?.latest === pkgVersion && d0?.protocol === PROTOCOL_VERSION, "dashboard flags the old daemon as outdated, with the latest version and its protocol");
    const rel = await fetch(`${B}/api/device/release`, { headers: { authorization: "Bearer nope" } });
    ok(rel.status === 401, "release info requires device credentials");
    const chk = run("update", "--check");
    ok(chk.exitCode === 10 && new RegExp(`v${pkgVersion.replace(/\./g, "\\.")}`).test(chk.stdout.toString()), "cli update --check reports an update (exit 10)");
    const st0 = JSON.parse(run("status", "--json").stdout.toString());
    ok(st0.serverVersion === pkgVersion && st0.serverProtocol === PROTOCOL_VERSION && st0.latest === pkgVersion, "cli status knows the server's version, protocol and latest daemon");

    // (a) triggered from the dashboard
    const upd = await rpcTo(updId, "daemon.update", {});
    ok(upd.status === 200 && upd.data.result.updating === true && upd.data.result.to === pkgVersion, "dashboard can trigger a daemon update");
    const d1 = await waitDev((d) => d.online && d.version === pkgVersion, 90_000);
    const nl0 = String.fromCharCode(10);
    ok(!!d1 && d1.freshness === "current", "daemon came back online on the new version after a dashboard-triggered update",
      (() => { try { return readFileSync(join(instDir, "daemon.log"), "utf8").trim().split(nl0).slice(-12).join(nl0); } catch (e) { return String(e); } })());
    ok(run("version").stdout.toString().trim() === pkgVersion, "the installed binary on disk is now the new version");
    ok((await rpcTo(updId, "daemon.update", {})).data.result?.updating === false, "a current daemon reports 'already up to date'");

    // (b) triggered from the CLI: put the old binary back first
    const stNow = JSON.parse(run("status", "--json").stdout.toString());
    try { if (stNow.running) { const sf = JSON.parse(readFileSync(join(instDir, "status.json"), "utf8")); process.kill(sf.pid); } } catch {}
    await Bun.sleep(1500);
    rmSync(inst + ".old", { force: true });
    await copyRetry(join(tmp, "doroko-old" + (process.platform === "win32" ? ".exe" : "")), inst);
    const oldProc2 = Bun.spawn([inst, "run"], { env: uEnv as any, cwd: tmp, stdout: "ignore", stderr: "ignore" });
    procs.push(oldProc2);
    ok(!!(await waitDev((d) => d.online && d.version === "0.0.1", 30_000)), "old daemon is back for the CLI update test");
    const cu = run("update");
    const nl = String.fromCharCode(10);
    const logTail = (() => { try { return readFileSync(join(instDir, "daemon.log"), "utf8").trim().split(nl).slice(-8).join(nl); } catch (e) { return String(e); } })();
    ok(cu.exitCode === 0 && /connected/.test(cu.stdout.toString()), "cli update downloads, verifies, installs, restarts and reconnects", cu.stdout.toString() + cu.stderr.toString() + nl + "--- daemon.log tail:" + nl + logTail);
    ok(run("version").stdout.toString().trim() === pkgVersion, "cli update replaced the binary");
    ok(!!(await waitDev((d) => d.online && d.version === pkgVersion, 30_000)), "device reports the new version after cli update");
    ok(run("update", "--check").exitCode === 0, "cli update --check says up to date (exit 0)");

    // (c) the device owner can disable remote (server-triggered) updates
    mkdirSync(instDir, { recursive: true });
    writeFileSync(join(instDir, "policy.json"), JSON.stringify({ updates: { allowRemote: false } }));
    const blocked = await rpcTo(updId, "daemon.update", { force: true });
    ok(blocked.status === 422 && /disabled/.test(blocked.data.error), "policy updates.allowRemote=false blocks server-triggered updates");

    // (d) a server that raises the minimum protocol refuses an old daemon; the daemon reports why and updates itself ONCE (no loop)
    {
      const PORT2 = PORT + 1, B2 = `http://localhost:${PORT2}`, data2 = join(tmp, "data2");
      mkdirSync(data2, { recursive: true });
      const hash = await Bun.password.hash("correct-horse-battery", { algorithm: "argon2id" });
      const seed = Bun.spawnSync([process.execPath, "-e", `import("${join(root, "server", "db.ts").replace(/\\/g, "/")}").then(({db}) => db.query("INSERT INTO users (username,pw_hash,created_at) VALUES (?,?,?)").run("tester", process.env.PWH, Date.now()))`],
        { cwd: root, env: { ...process.env, DOROKO_DATA: data2, DOROKO_PORT: String(PORT2), DOROKO_PUBLIC_URL: B2, PWH: hash } as any });
      const srv2 = Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, stdout: "ignore", stderr: "ignore",
        env: { ...process.env, DOROKO_DATA: data2, DOROKO_PORT: String(PORT2), DOROKO_PUBLIC_URL: B2, DOROKO_DIST: tmpDist, DOROKO_MIN_DAEMON_PROTOCOL: String(PROTOCOL_VERSION + 1), DOROKO_ALLOW_UNSIGNED_DAEMONS: "1" } as any });
      procs.push(srv2);
      for (let i = 0; i < 60; i++) { try { await fetch(B2); break; } catch { await Bun.sleep(150); } }
      const lg2 = await fetch(B2 + "/api/login", { method: "POST", headers: { origin: B2, "content-type": "application/json" }, body: JSON.stringify({ username: "tester", password: "correct-horse-battery" }) });
      const ck2 = lg2.headers.get("set-cookie")!.split(";")[0]!, cs2 = (await lg2.json()).csrf;
      const en2 = await (await fetch(B2 + "/api/enroll", { method: "POST", headers: { origin: B2, cookie: ck2, "x-csrf-token": cs2, "content-type": "application/json" }, body: JSON.stringify({ platform: "linux" }) })).json();
      const tok2 = /DOROKO_TOKEN='([^']+)'/.exec(en2.command)![1]!;

      const hi = join(tmp, "home-inc"); mkdirSync(hi, { recursive: true });
      const iEnv = { ...uEnv, HOME: hi, USERPROFILE: hi, LOCALAPPDATA: join(hi, "AppData", "Local"), XDG_CONFIG_HOME: join(hi, ".config") } as Record<string, string>;
      const iDir = process.platform === "win32" ? join(iEnv.LOCALAPPDATA!, "Doroko") : process.platform === "darwin" ? join(hi, "Library", "Application Support", "Doroko") : join(iEnv.XDG_CONFIG_HOME!, "doroko");
      mkdirSync(iDir, { recursive: true });
      const iexe = join(iDir, exeName);
      await copyRetry(join(tmp, "doroko-old" + (process.platform === "win32" ? ".exe" : "")), iexe);
      Bun.spawnSync([iexe, "enroll", "--server", B2], { env: { ...iEnv, DOROKO_TOKEN: tok2 } as any, cwd: tmp });
      const ip = Bun.spawn([iexe, "run"], { env: iEnv as any, cwd: tmp, stdout: "ignore", stderr: "ignore" });
      procs.push(ip);
      const istatus = () => { try { return JSON.parse(readFileSync(join(iDir, "status.json"), "utf8")); } catch { return null; } };
      const iver = () => Bun.spawnSync([iexe, "version"], { env: iEnv as any }).stdout.toString().trim();
      let stt: any = null;
      for (let i = 0; i < 120 && iver() !== pkgVersion; i++) await Bun.sleep(500); // wait for the automatic update
      ok(iver() === pkgVersion, "a daemon refused as too old updates itself to the server's latest build");
      for (let i = 0; i < 60; i++) { stt = istatus(); if (stt?.version === pkgVersion && /requires a newer daemon/.test(stt?.lastError ?? "")) break; await Bun.sleep(500); }
      ok(stt?.version === pkgVersion && /requires a newer daemon/.test(stt?.lastError ?? ""), "the new daemon reports that the server still requires a newer protocol (status lastError)");
      const v1 = iver(); await Bun.sleep(4000);
      ok(iver() === v1 && istatus()?.state !== "updating", "the daemon does not keep re-downloading when no newer build exists (no update loop)");
      try { if (stt?.pid) process.kill(stt.pid); } catch {}
      srv2.kill();
    }

    // cleanup: stop the daemon we started, forget the device
    try { const sf = JSON.parse(readFileSync(join(instDir, "status.json"), "utf8")); process.kill(sf.pid); } catch {}
    const ud = await updDev(); if (ud) await call(`/api/devices/${ud.id}`, "DELETE");
  }

  // ---- branches: create, fast-forward merge, delete (merged only) ----
  ok((await rpc("git.branch.create", { ws, name: "feat-x" })).status === 200, "create and switch to a branch");
  writeFileSync(join(repo, "feat.txt"), "feature work\n");
  ok((await rpc("git.stage", { ws, paths: ["feat.txt"] })).status === 200, "stage a file on the branch");
  ok((await rpc("git.commit", { ws, message: "feat commit" })).status === 200, "commit on the branch");
  ok((await rpc("git.checkout", { ws, branch: "main" })).status === 200, "switch back to main");
  const unmerged = await rpc("git.branch.delete", { ws, name: "feat-x" });
  ok(unmerged.status === 422 && /not fully merged/i.test(unmerged.data.error), "deleting an unmerged branch is refused (no work lost)");
  ok((await rpc("git.merge", { ws, name: "feat-x" })).status === 200, "fast-forward merge succeeds");
  ok(await Bun.file(join(repo, "feat.txt")).exists(), "the merged work is now on main");
  ok((await rpc("git.branch.delete", { ws, name: "feat-x" })).status === 200, "a merged branch can be deleted");
  ok(!((await rpc("git.branches", { ws })).data.result as any[]).some((b) => b.name === "feat-x"), "the deleted branch is gone");
  ok((await rpc("git.branch.delete", { ws, name: "main" })).status === 422, "the checked-out branch cannot be deleted");
  ok((await rpc("git.merge", { ws, name: "--abort" })).status === 400 && (await rpc("git.branch.delete", { ws, name: "-D" })).status === 400, "option-like branch names are rejected before reaching git");

  // publishing a new branch: with no remote configured the user gets guidance, not a raw git error
  ok((await rpc("git.branch.create", { ws, name: "pub-x" })).status === 200, "create a branch to publish");
  const pub = await rpc("git.push", { ws });
  ok(pub.status === 422 && /no remote/i.test(pub.data.error) && /git remote add/.test(pub.data.error), "publishing without a remote explains how to add one");
  await rpc("git.checkout", { ws, branch: "main" });
  ok((await rpc("git.branch.delete", { ws, name: "pub-x" })).status === 200, "cleanup: delete the publish-test branch");

  // ---- owner policy via the CLI is enforced by the daemon: read-only mode, git network switch, denied folders ----
  cli("readonly", "on");
  const ro = await rpc("git.commit", { ws, message: "must be blocked" });
  ok(ro.status === 422 && /read-only/.test(ro.data.error), "read-only mode blocks state-changing calls (commit)");
  ok((await rpc("ws.add", { path: join(home, "proj") })).status === 422, "read-only mode blocks adding workspaces");
  ok((await rpc("git.status", { ws })).status === 200 && (await rpc("git.log", { ws, limit: 1 })).status === 200 && (await rpc("fs.tree", { ws, path: "" })).status === 200, "read-only mode still allows reading");
  ok((await rpc("git.stash", { ws, action: "count" })).status === 200 && (await rpc("git.stash", { ws, action: "push" })).status === 422, "read-only mode allows the stash count but not stashing");
  cli("readonly", "off");
  ok((await rpc("git.checkout", { ws, branch: "main" })).status === 200, "switching read-only off restores write access immediately");

  cli("network", "off");
  const nw = await rpc("git.fetch", { ws });
  ok(nw.status === 422 && /network/.test(nw.data.error), "network off blocks git fetch");
  ok((await rpc("ws.clone", { url: "https://example.com/a/b.git" })).status === 422, "network off blocks clone");
  ok((await rpc("git.status", { ws })).status === 200, "network off leaves local git working");
  cli("network", "on");

  const privDir = join(home, "private-notes"); mkdirSync(privDir, { recursive: true });
  const listsPriv = async () => ((await rpc("ws.browse", { path: home })).data.result.dirs as any[]).some((d) => d.name === "private-notes");
  ok(await listsPriv(), "a normal folder inside home is listed");
  ok(cli("deny", privDir).exitCode === 0 && !(await listsPriv()), "cli deny hides it from the dashboard immediately");
  ok((await rpc("ws.browse", { path: privDir })).status === 422 && (await rpc("ws.add", { path: privDir })).status === 422, "a denied folder can be neither browsed nor added");
  ok(cli("undeny", privDir).exitCode === 0 && await listsPriv(), "cli undeny brings it back");

  ok(cli("policy", "set", "agents.enabled", "on").exitCode === 0 && cli("policy", "get", "agents.enabled").stdout.toString().trim() === "true", "cli policy set/get round-trips");
  cli("policy", "set", "agents.enabled", "off");
  ok(cli("policy", "set", "bogus", "on").exitCode !== 0 && cli("policy", "set", "allowedRoots", "x").exitCode !== 0, "cli policy set rejects unknown keys and folder lists");
  ok(/readOnly/.test(cli("policy", "keys").stdout.toString()), "cli policy keys lists the available settings");
  ok(cli("policy", "reset", "--yes").exitCode === 0 && /Read-only mode\s+off/.test(cli("policy").stdout.toString()), "cli policy reset restores the defaults");

  // ---- Antigravity CLI: detected, but no sessions (its CLI has no enforceable read-only mode); its data folders are protected ----
  const detected = (await rpc("agents.detect")).data.result as { id: string; sessions: boolean; note: string }[];
  const agy = detected.find((a) => a.id === "antigravity");
  ok(!!agy && agy.sessions === true, "agents.detect lists Antigravity CLI as a session-capable agent");
  ok(detected.every((a) => a.sessions === true), "every listed agent supports sessions");
  ok((await rpc("agent.run", { ws, agent: "antigravity", prompt: "hello" })).status >= 400, "starting an Antigravity session fails cleanly when it is not installed");
  for (const d of [".gemini", ".antigravity"]) mkdirSync(join(home, d), { recursive: true });
  const hiddenList = ((await rpc("ws.browse", { path: home, hidden: true })).data.result.dirs as any[]).map((x) => x.name);
  ok(!hiddenList.includes(".gemini") && !hiddenList.includes(".antigravity"), "Antigravity/Gemini data folders never appear in the browser, even with hidden folders shown");
  ok((await rpc("ws.add", { path: join(home, ".gemini") })).status === 422, "the Gemini/Antigravity data folder cannot be added as a workspace");

  // ---- log viewer API: paging, filters, search, validation ----
  let lp: any = null;
  for (let i = 0; i < 40 && !(lp?.rows?.length >= 2); i++) { lp = (await call(`/api/devices/${devId}/logs?limit=50`)).data; if (!(lp?.rows?.length >= 2)) await Bun.sleep(250); }
  ok(Array.isArray(lp?.rows) && lp.rows.length >= 2 && typeof lp.counts?.info === "number" && lp.newest >= lp.rows.at(-1).seq, "log API returns rows, per-level counts and the newest seq");
  ok(lp.rows.every((r: any, i: number) => i === 0 || r.seq > lp.rows[i - 1].seq), "log rows are ordered oldest to newest");
  const two = (await call(`/api/devices/${devId}/logs?limit=2`)).data;
  ok(two.rows.length === 2 && two.hasMore === true && two.rows[1].seq === lp.rows.at(-1).seq, "limit returns the newest entries and says there are older ones");
  const older = (await call(`/api/devices/${devId}/logs?limit=2&before=${two.rows[0].seq}`)).data;
  ok(older.rows.length >= 1 && older.rows.every((r: any) => r.seq < two.rows[0].seq), "before pages back to older entries");
  const tail = (await call(`/api/devices/${devId}/logs?after=${lp.rows[0].seq}&limit=500`)).data;
  ok(tail.rows.every((r: any) => r.seq > lp.rows[0].seq), "after returns only newer entries (live tail)");
  const found = (await call(`/api/devices/${devId}/logs?q=${encodeURIComponent("CONNECTED")}`)).data;
  ok(found.rows.length > 0 && found.rows.every((r: any) => /connected/i.test(r.msg)), "log search is case-insensitive");
  ok((await call(`/api/devices/${devId}/logs?level=error`)).data.rows.every((r: any) => r.level === "error"), "log level filter works");
  ok((await call(`/api/devices/${devId}/logs?before=abc`)).status === 400 && (await call(`/api/devices/${devId}/logs?level=debug`)).status === 400, "bad log parameters are rejected");
  ok((await call(`/api/devices/nope-nope/logs`)).status === 404, "logs of a device you do not own are not found");

  // ---- errors in the last 24h are surfaced on the device list (monitoring at a glance) ----
  const errCount = async () => ((await call("/api/devices")).data as any[]).find((d) => d.id === devId).errors24h as number;
  const before = await errCount();
  db.query("INSERT INTO device_logs (device_id, seq, ts, level, msg) VALUES (?,?,?,?,?)").run(devId, 900_001, Date.now(), "error", "e2e injected recent error");
  db.query("INSERT INTO device_logs (device_id, seq, ts, level, msg) VALUES (?,?,?,?,?)").run(devId, 900_002, Date.now() - 3 * 86_400_000, "error", "e2e injected OLD error");
  ok(typeof before === "number" && (await errCount()) === before + 1, "device list counts errors from the last 24h and ignores older ones");
  db.query("DELETE FROM device_logs WHERE device_id = ? AND seq >= 900000").run(devId);
  ok((await errCount()) === before, "the count drops back when the errors are gone");

  // ---- the full git suite, against real git: conflicting merge, resolution, abort, amend, undo, revert, cherry-pick, stash, tags ----
  const sdirS = join(home, "suite"); mkdirSync(sdirS, { recursive: true });
  const gS = (...a: string[]) => sh(sdirS, "git", "-c", "user.name=t", "-c", "user.email=t@t", ...a);
  const goutS = (...a: string[]) => gS(...a).stdout.toString().trim();
  const putS = (f: string, t: string) => writeFileSync(join(sdirS, f), t);
  const commitAllS = (m: string) => { gS("add", "-A"); gS("commit", "-qm", m); };
  gS("init", "-q", "-b", "main");
  putS("conf.txt", "line1\nshared\nline3\n"); commitAllS("base");
  const baseHashS = goutS("rev-parse", "HEAD");
  gS("checkout", "-q", "-b", "feat"); putS("conf.txt", "line1\nFEAT version\nline3\n"); putS("feat-only.txt", "f\n"); commitAllS("feat change");
  gS("checkout", "-q", "main"); putS("conf.txt", "line1\nMAIN version\nline3\n"); commitAllS("main change");
  const swS = (await rpc("ws.add", { path: sdirS })).data.result.id as string;
  const RS = (method: string, params: any = {}) => rpc(method, { ws: swS, ...params });
  const statS = async () => (await RS("git.status")).data.result;

  ok((await statS()).op === null, "no operation in progress on a clean repo");
  const ffS = await RS("git.merge", { name: "feat", mode: "ff-only" });
  ok(ffS.status === 422 && /fast-forward/i.test(ffS.data.error), "a fast-forward-only merge of diverged branches is refused with git's reason");
  const mgS = await RS("git.merge", { name: "feat", mode: "merge" });
  ok(mgS.status === 200 && mgS.data.result.conflicts === true, "a real merge that conflicts is reported as conflicts, not an error");
  let stS = await statS();
  ok(stS.op === "merge" && stS.entries.some((e: any) => e.path === "conf.txt" && e.conflict), "status shows a merge in progress and the conflicted file");
  const cfS = (await RS("git.conflicts", { path: "conf.txt" })).data.result;
  ok(cfS.count === 1 && !cfS.malformed && cfS.segments.some((x: any) => x.kind === "conflict" && x.ours === "MAIN version\n" && x.theirs === "FEAT version\n"), "git.conflicts returns the blocks (ours and theirs)");
  ok((await RS("git.op.continue")).status === 422, "continuing while conflicts remain is refused");
  ok((await RS("git.resolve", { path: "feat-only.txt", mode: "ours" })).status === 422, "resolving a file that is not in conflict is refused");
  ok((await RS("git.resolve", { path: "conf.txt", choices: ["ours", "theirs"] })).status === 422, "the number of choices must match the number of conflicts");
  ok((await RS("git.resolve", { path: "conf.txt", choices: ["both"] })).status === 200, "resolve block by block (keep both)");
  ok(await Bun.file(join(sdirS, "conf.txt")).text() === "line1\nMAIN version\nFEAT version\nline3\n", "the file on disk is exactly the chosen result, with no markers");
  stS = await statS();
  ok(!stS.entries.some((e: any) => e.conflict) && stS.op === "merge", "after resolving, no conflicts remain but the merge is still open");
  ok((await RS("git.op.continue", { message: "Merge feat into main" })).status === 200 && (await statS()).op === null, "continuing completes the merge");
  const headS = (await RS("git.log", { limit: 1 })).data.result[0];
  ok(headS.subject === "Merge feat into main" && (await RS("git.show", { commit: headS.hash })).data.result.parents.length === 2, "the result is a merge commit with two parents");

  // abort path: a second conflicting branch, merged then aborted
  gS("checkout", "-q", "-b", "feat2", baseHashS); putS("conf.txt", "line1\nFEAT2 version\nline3\n"); commitAllS("feat2 change");
  gS("checkout", "-q", "main");
  ok((await RS("git.merge", { name: "feat2", mode: "merge" })).data.result.conflicts === true, "a second conflicting merge stops on conflicts");
  ok((await RS("git.resolve", { path: "conf.txt", mode: "theirs" })).status === 200 && (await Bun.file(join(sdirS, "conf.txt")).text()).includes("FEAT2"), "resolve the whole file from one side (theirs)");
  ok((await RS("git.op.abort")).status === 200 && (await statS()).op === null, "abort cancels the merge");
  ok(await Bun.file(join(sdirS, "conf.txt")).text() === "line1\nMAIN version\nFEAT version\nline3\n", "abort restores the files exactly as they were beforeS the merge");
  ok((await RS("git.op.abort")).status === 422, "abort with nothing in progress is refused");

  // amend / undo
  putS("a.txt", "first\n"); commitAllS("to amend");
  const beforeS = (await RS("git.log", { limit: 5 })).data.result;
  putS("a.txt", "first\nsecond\n"); gS("add", "-A");
  ok((await RS("git.commit", { amend: true })).status === 200, "amend the last commit (keeping its message)");
  let afterS = (await RS("git.log", { limit: 5 })).data.result;
  ok(afterS.length === beforeS.length && afterS[0].hash !== beforeS[0].hash && afterS[0].subject === "to amend", "amend replaces the last commit, same message, new hash");
  putS("a.txt", "first\nsecond\nthird\n"); gS("add", "-A");
  const amMsg = await RS("git.commit", { amend: true, message: "amended subject" });
  ok(amMsg.status === 200 && (await RS("git.log", { limit: 1 })).data.result[0].subject === "amended subject", "amend with a new message", JSON.stringify(amMsg.data));
  const undo = await RS("git.undo");
  ok(undo.status === 200 && (await RS("git.log", { limit: 1 })).data.result[0].subject !== "amended subject", "undo last commit moves HEAD back", JSON.stringify(undo.data));
  const stAfterUndo = await RS("git.status");
  ok(stAfterUndo.status === 200 && (stAfterUndo.data.result.entries as any[]).some((e) => e.path === "a.txt" && e.index !== "."), "undo keeps the changes staged (nothing is lost)", JSON.stringify(stAfterUndo.data).slice(0, 300));
  gS("commit", "-qm", "recommitted");

  // revert / cherry-pick
  putS("r.txt", "revert me\n"); commitAllS("add r.txt");
  const rHashS = goutS("rev-parse", "HEAD");
  ok((await RS("git.revert", { commit: rHashS })).data.result.conflicts === false && !(await Bun.file(join(sdirS, "r.txt")).exists()), "revert undoes a commit with a new commit");
  ok((await RS("git.log", { limit: 1 })).data.result[0].subject.startsWith("Revert"), "the revert is recorded as a commit");
  gS("checkout", "-q", "-b", "pick", "main"); putS("p.txt", "picked\n"); commitAllS("add p.txt");
  const pHashS = goutS("rev-parse", "HEAD");
  gS("checkout", "-q", "main");
  ok((await RS("git.cherrypick", { commit: pHashS })).data.result.conflicts === false && await Bun.file(join(sdirS, "p.txt")).exists(), "cherry-pick applies a commit from another branch");
  ok((await RS("git.revert", { commit: headS.hash })).status === 422, "reverting a merge commit is refused (needs a parent choice)");

  // stashes
  putS("a.txt", "stash me\n");
  ok((await RS("git.stash", { action: "push", message: "my wip" })).status === 200, "stash with a message");
  let slS = (await RS("git.stash", { action: "list" })).data.result.stashes;
  ok(slS.length === 1 && slS[0].index === 0 && /my wip/.test(slS[0].message), "the stash list shows the message");
  ok((await RS("git.stash", { action: "apply", index: 0 })).data.result.conflicts === false && (await Bun.file(join(sdirS, "a.txt")).text()) === "stash me\n", "apply restores the changes");
  ok((await RS("git.stash", { action: "list" })).data.result.stashes.length === 1, "apply keeps the stash");
  ok((await RS("git.stash", { action: "drop", index: 0 })).status === 200 && (await RS("git.stash", { action: "list" })).data.result.stashes.length === 0, "drop removes it");
  gS("checkout", "--", "a.txt");

  // tags
  ok((await RS("git.tag.create", { name: "v1-light" })).status === 200 && (await RS("git.tag.create", { name: "v1-note", message: "release one" })).status === 200, "create a lightweight and an annotated tag");
  const tlS = (await RS("git.tag.list")).data.result as any[];
  ok(tlS.some((t) => t.name === "v1-light" && !t.annotated) && tlS.some((t) => t.name === "v1-note" && t.annotated && /release one/.test(t.subject)), "the tag list tells them apart");
  ok((await RS("git.tag.delete", { name: "v1-light" })).status === 200 && !((await RS("git.tag.list")).data.result as any[]).some((t) => t.name === "v1-light"), "delete a tag");

  // file history, commit details, detached checkout
  const fhS = (await RS("git.log", { path: "conf.txt", limit: 20 })).data.result as any[];
  ok(fhS.length >= 2 && fhS.every((c) => c.subject !== "add p.txt") && fhS.some((c) => c.subject === "main change"), "file history lists only the commits that touched the file");
  const sh1S = (await RS("git.show", { commit: rHashS })).data.result;
  ok(sh1S.message.startsWith("add r.txt") && sh1S.author === "t" && sh1S.parents.length === 1, "git.show returns the commit details");
  ok((await RS("git.checkout", { branch: rHashS, detach: true })).status === 200 && (await statS()).branch === "(detached)", "checkout a commit (detached HEAD)");
  ok((await RS("git.checkout", { branch: "main" })).status === 200 && (await statS()).branch === "main", "and back to the branch");

  // image preview
  const PNGS = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  writeFileSync(join(sdirS, "pixel.png"), Buffer.from(PNGS, "base64"));
  putS("icon.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>');
  const imS = (await RS("fs.raw", { path: "pixel.png" })).data.result;
  ok(imS.mime === "image/png" && imS.data === PNGS && !imS.tooLarge, "fs.raw returns an image as base64 with its mime type");
  ok((await RS("fs.raw", { path: "icon.svg" })).data.result.mime === "image/svg+xml", "svg previews too");
  ok((await RS("fs.raw", { path: "conf.txt" })).status === 422, "fs.raw refuses anything that is not an image");
  writeFileSync(join(sdirS, "huge.png"), Buffer.alloc(3 * 1024 * 1024));
  ok((await RS("fs.raw", { path: "huge.png" })).data.result.tooLarge === true, "oversized images are reported, not sent");
  {
    const piece0 = (await RS("fs.raw", { path: "huge.png", offset: 0 })).data.result;
    const piece1 = (await RS("fs.raw", { path: "huge.png", offset: Buffer.from(piece0.data, "base64").length })).data.result;
    ok(!piece0.tooLarge && Buffer.from(piece0.data, "base64").length === 3 * 699050 && piece0.data + piece1.data === Buffer.alloc(3 * 1024 * 1024).toString("base64"), "a big image is sent in pieces that join back into the exact file");
    ok((await RS("fs.raw", { path: "huge.png", offset: -1 })).status === 400 && (await RS("fs.raw", { path: "huge.png", offset: 1.5 })).status === 400, "a bad piece offset is refused");
    ok((await RS("fs.raw", { path: "../escape.png", offset: 0 })).status === 400, "the piece offset does not loosen the path rules");
  }
  ok((await RS("fs.raw", { path: "../escape.png" })).status === 400 && (await RS("fs.raw", { path: "/etc/hosts.png" })).status === 400, "path traversal and absolute paths never reach fs.raw");
  writeFileSync(join(sdirS, "x.png.txt"), "not an image"); // an image-looking name is not enough: the extension decides
  ok((await RS("fs.raw", { path: "x.png.txt" })).status === 422, "only the real extension counts");

  // before/after image previews: git.blob serves an image as it is in HEAD or in the index
  const blobA = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const blobB = Buffer.concat([blobA, Buffer.from("v2")]);
  writeFileSync(join(sdirS, "blob.png"), blobA); gS("add", "blob.png"); gS("commit", "-qm", "blob v1");
  writeFileSync(join(sdirS, "blob.png"), blobB); // changed in the working copy only
  const bHead = (await RS("git.blob", { path: "blob.png", rev: "HEAD" })).data.result, bIdx0 = (await RS("git.blob", { path: "blob.png", rev: "index" })).data.result;
  ok(bHead.data === blobA.toString("base64") && bIdx0.data === blobA.toString("base64") && bHead.mime === "image/png", "git.blob returns the committed image (HEAD and index agree while nothing is staged)");
  const blobCommit = goutS("rev-parse", "HEAD");
  const bAtCommit = (await RS("git.blob", { path: "blob.png", rev: blobCommit })).data.result, bParent = (await RS("git.blob", { path: "blob.png", rev: blobCommit + "^" })).data.result;
  ok(bAtCommit.data === blobA.toString("base64") && bParent.missing === true, "git.blob can read an image as of a commit, and as of its parent (where a new file does not exist yet)");
  ok((await RS("git.blob", { path: "blob.png", rev: "HEAD~1" })).status === 400 && (await RS("git.blob", { path: "blob.png", rev: blobCommit + "^^" })).status === 400 && (await RS("git.blob", { path: "blob.png", rev: "--output=x" })).status === 400, "any other revision syntax is refused");
  gS("add", "blob.png");
  const bIdx1 = (await RS("git.blob", { path: "blob.png", rev: "index" })).data.result, bHead1 = (await RS("git.blob", { path: "blob.png", rev: "HEAD" })).data.result;
  ok(bIdx1.data === blobB.toString("base64") && bHead1.data === blobA.toString("base64"), "after staging, the index has the new image and HEAD still has the old one");
  writeFileSync(join(sdirS, "brand-new.png"), blobA);
  const bNew = (await RS("git.blob", { path: "brand-new.png", rev: "HEAD" })).data.result;
  ok(bNew.missing === true && bNew.data === "", "a file that is not in that version is reported as missing (a new file has no 'before')");
  ok((await RS("git.blob", { path: "conf.txt", rev: "HEAD" })).status === 422, "git.blob refuses anything that is not an image");
  ok((await RS("git.blob", { path: "../escape.png", rev: "HEAD" })).status === 400 && (await RS("git.blob", { path: "blob.png", rev: "abc123" })).status === 400 && (await RS("git.blob", { path: "blob.png", rev: "HEAD:../../x" })).status === 400, "git.blob rejects traversal and any revision other than HEAD or index");
  writeFileSync(join(sdirS, ".env.png"), blobA); gS("add", "-f", ".env.png");
  ok((await RS("git.blob", { path: ".env.png", rev: "index" })).status === 422, "git.blob will not serve a secret-named file even if it is tracked");
  gS("rm", "-q", "--cached", ".env.png"); rmSync(join(sdirS, ".env.png"), { force: true });
  cli("readonly", "on");
  ok((await RS("git.blob", { path: "blob.png", rev: "HEAD" })).status === 200, "git.blob is a read, so read-only mode still allows it");
  cli("readonly", "off");
  // read-only mode blocks every new state-changing operation but not the reads
  cli("readonly", "on");
  for (const [m, params] of [["git.undo", {}], ["git.tag.create", { name: "ro-tag" }], ["git.op.abort", {}], ["git.resolve", { path: "conf.txt", mode: "ours" }], ["git.revert", { commit: rHashS }], ["git.cherrypick", { commit: pHashS }], ["git.stash", { action: "drop", index: 0 }]] as [string, any][])
    ok((await RS(m, params)).status === 422 && /read-only/.test((await RS(m, params)).data.error), `read-only mode blocks ${m}`);
  ok((await RS("git.tag.list")).status === 200 && (await RS("git.show", { commit: rHashS })).status === 200 && (await RS("git.stash", { action: "list" })).status === 200 && (await RS("fs.raw", { path: "pixel.png" })).status === 200, "read-only mode still allows reading tags, commits, stashes and images");
  cli("readonly", "off");

  // ---- live updates: dashboard websocket (same-origin + session), the device watches only what is open, content-free hints ----
  const dashUrl = B.replace("http", "ws") + "/ws/dashboard";
  const openDash = (hdr: Record<string, string>) => new Promise<{ sock: WebSocket; msgs: any[]; closed: Promise<number> }>((res) => {
    const msgs: any[] = [];
    const sock = new WebSocket(dashUrl, { headers: hdr } as any);
    const closed = new Promise<number>((r) => { sock.onclose = (e) => r(e.code); });
    sock.onmessage = (e) => msgs.push(JSON.parse(String(e.data)));
    sock.onopen = () => res({ sock, msgs, closed });
    sock.onerror = () => setTimeout(() => res({ sock, msgs, closed }), 50);
  });
  const waitFor = async (f: () => boolean, ms = 6000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (f()) return true; await Bun.sleep(80); } return f(); };
  ok((await openDash({ origin: B })).sock.readyState !== 1, "dashboard socket without a session is refused");
  ok((await openDash({ origin: "http://evil.example", cookie })).sock.readyState !== 1, "dashboard socket from a foreign origin is refused (no cross-site websocket hijacking)");
  ok((await openDash({ cookie })).sock.readyState !== 1, "dashboard socket without an Origin header is refused");
  const dash = await openDash({ origin: B, cookie });
  ok(dash.sock.readyState === 1 && await waitFor(() => dash.msgs.some((m) => m.t === "hello")), "an authenticated same-origin dashboard socket is accepted");
  const sub = (items: any[]) => dash.sock.send(JSON.stringify({ t: "sub", items }));
  sub([{ dev: devId, ws: swS }]);
  await Bun.sleep(900); // the server tells the device, the device starts watching
  const wfile = join(sdirS, "live-" + Date.now() + ".txt");
  writeFileSync(wfile, "hello\n");
  ok(await waitFor(() => dash.msgs.some((m) => m.t === "changed" && m.dev === devId && m.ws === swS && m.ev === "fs")), "a file change in a watched workspace reaches the dashboard as a hint");
  ok(dash.msgs.filter((m) => m.t === "changed").every((m) => Object.keys(m).sort().join() === "dev,ev,t,ws"), "hints carry only ids, never file names or content");
  dash.msgs.length = 0;
  gS("add", "-A");
  ok(await waitFor(() => dash.msgs.some((m) => m.t === "changed" && m.ev === "git")), "staging (a change inside .git) arrives as a git hint");
  gS("commit", "-qm", "live test");
  await Bun.sleep(1200);
  dash.msgs.length = 0;
  for (let i = 0; i < 5; i++) { await RS("git.status"); await Bun.sleep(100); } // reading status must not cause events (no feedback loop)
  await Bun.sleep(1500);
  ok(!dash.msgs.some((m) => m.t === "changed"), "reading git status does not itself generate change events");
  sub([]);
  await Bun.sleep(900);
  dash.msgs.length = 0;
  writeFileSync(join(sdirS, "after-unsub.txt"), "x\n");
  await Bun.sleep(1800);
  ok(!dash.msgs.some((m) => m.t === "changed"), "after unsubscribing, nothing is watched or sent");
  sub([{ dev: "someone-elses-device", ws: swS }]);
  await Bun.sleep(600);
  writeFileSync(join(sdirS, "foreign.txt"), "x\n");
  await Bun.sleep(1500);
  ok(!dash.msgs.some((m) => m.t === "changed"), "subscribing to a device you do not own is ignored");
  dash.sock.send("not json");
  ok(await Promise.race([dash.closed, Bun.sleep(3000).then(() => -1)]) === 1008, "a malformed message closes the socket");
  { // device presence is pushed too
    const d2 = await openDash({ origin: B, cookie });
    await waitFor(() => d2.msgs.some((m) => m.t === "hello"));
    d2.sock.close();
  }

  // ---- API and RPC carried over the dashboard socket obey the same guards as the HTTP ones ----
  {
    const dws = await openDash({ origin: B, cookie });
    await waitFor(() => dws.msgs.some((m) => m.t === "hello"));
    let nid = 0;
    const ask = async (msg: any, kind: "api_res" | "rpc_res") => { const id = "w" + ++nid; dws.sock.send(JSON.stringify({ ...msg, id })); await waitFor(() => dws.msgs.some((m) => m.t === kind && m.id === id), 4000); return dws.msgs.find((m) => m.t === kind && m.id === id); };
    const api = (path: string, method: string, csrfTok = csrf, body?: any) => ask({ t: "api", path, method, csrf: csrfTok, ...(body !== undefined ? { body } : {}) }, "api_res");
    const rpcW = (dev: string, method: string, params: any = {}) => ask({ t: "rpc", dev, method, params }, "rpc_res");
    ok((await api("/api/devices", "GET")).status === 200, "(the socket can list devices, as the page does)");
    ok((await api("/api/logout", "POST")).status === 404, "the socket cannot log you out (endpoint not on its allowlist)");
    ok((await api("/api/devices/x/../../logout", "POST")).status === 404, "a path that normalises to a forbidden endpoint is refused too");
    ok((await api("/api/login", "POST", csrf, { username: "x", password: "y" })).status === 404, "the socket cannot be used to log in as someone else");
    ok((await api("/api/enroll", "POST", "not-the-csrf-token", {})).status === 403, "a state-changing call with a wrong CSRF token is refused");
    ok((await api("/api/devices", "DELETE")).status === 404, "a method that is not allowed for an allowed path is refused");
    ok((await rpcW("someoneelsesdevice", "git.status", { ws: "x" })).ok === false, "an rpc to a device you do not own fails");
    const badRpc = await rpcW(devId, "shell.bogus", { cmd: "id" });
    ok(badRpc.ok === false && /invalid/.test(badRpc.error), "an rpc method that does not exist is refused");
    const traversal = await rpcW(devId, "fs.read", { ws: swS, path: "../../etc/passwd" });
    ok(traversal.ok === false, "a path-traversal rpc is refused over the socket as well");
    dws.sock.close();
  }

  // ---- clearing logs (server copy and local file); cleared entries must not come back ----
  const lb = (await call(`/api/devices/${devId}/logs?limit=1`)).data;
  ok(lb.total > 0 && typeof lb.pos === "number", "log API reports total and position for page ranges");
  ok((await call(`/api/devices/${devId}/logs`, "DELETE", { olderThanDays: 0 })).status === 400 && (await call(`/api/devices/${devId}/logs`, "DELETE", { olderThanDays: "x" })).status === 400, "clearing rejects an invalid age");
  const insOld = db.query("INSERT INTO device_logs (device_id, seq, ts, level, msg) VALUES (?,?,?,?,?)");
  for (let i = 0; i < 3; i++) insOld.run(devId, 800_001 + i, Date.now() - 60 * 86_400_000, "info", "e2e very old entry");
  const clrOld = await call(`/api/devices/${devId}/logs`, "DELETE", { olderThanDays: 30 });
  ok(clrOld.status === 200 && clrOld.data.removed >= 3, "clear older-than removes only old entries");
  ok((await call(`/api/devices/${devId}/logs`)).data.total > 0, "recent entries survive clear older-than");
  const clrAll = await call(`/api/devices/${devId}/logs`, "DELETE", {});
  ok(clrAll.status === 200 && clrAll.data.removed >= 1, "clear everything removes the rest");
  const emptied = (await call(`/api/devices/${devId}/logs`)).data;
  ok(emptied.rows.length === 0 && emptied.total === 0 && emptied.counts.info === 0, "the log is empty after clearing");
  await rpc("git.checkout", { ws, branch: "main" }); // makes the daemon write a fresh log line
  let fresh: any = null;
  for (let i = 0; i < 30 && !(fresh?.rows?.length > 0); i++) { await Bun.sleep(250); fresh = (await call(`/api/devices/${devId}/logs`)).data; }
  ok(fresh.rows.length > 0 && fresh.rows.every((r: any) => r.seq > lb.newest || r.ts > Date.now() - 60_000), "new entries keep flowing in after a clear, and cleared ones are not re-sent");
  ok((await call(`/api/devices/nope-nope/logs`, "DELETE", {})).status === 404, "you cannot clear logs of a device you do not own");
  ok(((await call("/api/account/audit")).data as any[]).some((e) => e.event === "device_log_cleared"), "clearing a log is recorded in the audit trail");
  const lc = cli("logs", "--clear", "--yes");
  ok(lc.exitCode === 0 && /cleared \d+ entries|already empty/.test(lc.stdout.toString()), "doroko logs --clear empties the local log file", lc.stdout.toString() + lc.stderr.toString());
  ok(cli("logs", "-n", "50").stdout.toString().split(String.fromCharCode(10)).filter((l) => l.trim()).length <= 4, "only the newest entry (plus anything logged since) is left locally");

  // ---- the server's own operations/security log: useful events, and never a secret ----
  await new Promise<void>((done) => { // a device presenting bad credentials: must fail, and must be logged
    const w = new WebSocket(B.replace("http", "ws") + "/ws/device", { headers: { authorization: "Bearer " + "a".repeat(16) + "." + "b".repeat(43) } } as any);
    w.onclose = () => done(); w.onerror = () => {}; setTimeout(done, 3000);
  });
  await Bun.sleep(400);
  const slogLines = serverLog.split(String.fromCharCode(10)).filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as any[];
  const evs = (name: string) => slogLines.filter((l) => l.event === name);
  ok(evs("start").length === 1 && evs("start")[0].version === pkgVersion && evs("start")[0].protocol === PROTOCOL_VERSION, "server logs a start line with its version and protocol");
  ok(evs("login").length >= 1 && evs("login_failed").length >= 1 && evs("device_connected").length >= 1, "server logs sign-ins, failed sign-ins and device connections");
  ok(evs("login_failed").every((l) => !("user" in l) && !JSON.stringify(l).includes("tester")), "a failed sign-in is logged by address only, never by the attempted username");
  ok(evs("ws_auth_failed").length >= 1 && evs("ws_auth_failed")[0].ip, "a websocket connection with bad credentials is rejected and logged (address only)");
  const secrets = [["the password", "correct-horse-battery"], ["the session cookie", cookie.split("=")[1] ?? "x".repeat(40)], ["the CSRF token", csrf], ["an enrollment token", tok]] as const;
  for (const [what, value] of secrets) ok(value.length > 8 && !serverLog.includes(value), `the server log never contains ${what}`);

  // ---- security audit trail ----
  const au = await call("/api/account/audit");
  const ev = (au.data as { event: string; detail: string }[]).map((e) => e.event);
  ok(au.status === 200 && ev.includes("login") && ev.includes("login_failed"), "audit log records sign-ins and failed sign-ins");
  ok(ev.includes("totp_enabled") && ev.includes("totp_disabled") && ev.includes("recovery_code_used"), "audit log records 2FA changes and recovery-code use");
  ok(ev.includes("device_enrolled") && ev.includes("enroll_token_created") && ev.includes("device_removed"), "audit log records device lifecycle events");
  ok(ev.includes("device_action") && (au.data as any[]).some((e) => e.event === "device_action" && /git\.commit/.test(e.detail)), "audit log records state-changing device actions");
  ok(!(au.data as any[]).some((e) => /second commit|TOP_SECRET|correct-horse-battery|DOROKO_TOKEN/i.test(e.detail)), "audit log never contains commit messages, secrets or passwords");
  ok(!(au.data as any[]).some((e) => e.event === "device_action" && /git\.(status|log|diff)/.test(e.detail)), "read-only device calls are not logged");
  const unauth = await fetch(B + "/api/account/audit");
  ok(unauth.status === 401, "audit log requires a session");

  // regression: a burst of logged operations must never get the device disconnected (it used to hit the log-upload rate limit)
  const burstStart = Date.now();
  for (let i = 0; i < 45; i++) await RS("git.checkout", { branch: "main" }); // each one writes a log line
  const devNow = ((await call("/api/devices")).data as any[]).find((d) => d.id === devId);
  ok(devNow.online === true, `the device stays connected through a burst of 45 logged operations (${Date.now() - burstStart} ms)`);

  // ---- uninstall from the dashboard: the daemon removes itself, then the device is deleted (what the UI does) ----
  const cfgFile = join(process.platform === "win32" ? dEnv.LOCALAPPDATA : dEnv.XDG_CONFIG_HOME, process.platform === "win32" ? "Doroko" : "doroko", "config.json");
  ok(await Bun.file(cfgFile).exists(), "daemon config exists before uninstall");
  ok((await rpc("daemon.uninstall")).status === 200, "daemon.uninstall rpc accepted");
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { await Bun.sleep(250); gone = !(await Bun.file(cfgFile).exists()); }
  ok(gone, "daemon removed its own config after uninstall");
  const del = await call(`/api/devices/${devId}`, "DELETE"); // the daemon already removed itself, so 404 is fine here (the UI ignores it)
  ok(del.status === 200 || del.status === 404, "dashboard delete after uninstall is harmless");
  ok((await countDevices()) === 0, "uninstalled device is gone from the dashboard list");
  await Bun.sleep(500);
  ok((await rpc("git.status", { ws })).status === 404, "removed device is gone");
} catch (e) {
  fail++; console.error("E2E CRASH", e);
} finally {
  for (const p of procs) { try { p.kill(); } catch {} }
  await Bun.sleep(300);
  if (process.env.E2E_KEEP) console.log("kept: " + tmp); else try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
