// Hermetic check of approved updates: real server, real compiled daemons, throwaway homes. Run: bun scripts/update-check.ts (about a minute and a half)
import { Database } from "bun:sqlite";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { clientProofText, credText, type AccountCred } from "../shared/account.ts";
import { createEncryptedDashboardClient } from "./dashboard-client.ts";
import { loadIdentity } from "../daemon/identity.ts";
import { identityText, signedRequest } from "../shared/identity.ts";
import { packBuild } from "../server/builds.ts";
import { platformKey } from "../shared/platform.ts";
import { signManifest, type SignedRelease } from "../shared/release.ts";
import { releaseHash, updateApprovalText } from "../shared/updateapproval.ts";
import { DAEMON_VERSION, PROTOCOL_VERSION } from "../shared/version.ts";
import { prepareIdentity } from "../web/accountkey.ts";

const root = join(import.meta.dir, ".."), tmp = mkdtempSync(join(tmpdir(), "doroko-updchk-")), win = process.platform === "win32";
const exeName = win ? "doroko.exe" : "doroko", procs: Bun.Subprocess[] = [], stops: (() => void)[] = [];
let pass = 0, fail = 0;
const ok = (c: unknown, name: string, extra: unknown = "") => { c ? pass++ : fail++; console.log(`${c ? "PASS" : "FAIL"} ${name}${c ? "" : `  -> ${String(extra)}`}`); };
const until = async <T>(f: () => T | Promise<T>, ms: number) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(300)) { const v = await f(); if (v) return v; } return null; };

const relSk = ed25519.utils.randomSecretKey();
const keys = JSON.stringify([{ id: "check-key", pubHex: Buffer.from(ed25519.getPublicKey(relSk)).toString("hex") }]);
const compile = async (out: string, version?: string) => (await Bun.spawn([process.execPath, "build", "daemon/main.ts", "--compile", "--minify", "--outfile", out,
  "--define", `process.env.DOROKO_RELEASE_PUBKEYS=${JSON.stringify(keys)}`, ...(version ? ["--define", `process.env.DOROKO_BUILD_VERSION=${JSON.stringify(version)}`] : [])], { cwd: root, stdout: "ignore", stderr: "inherit" }).exited) === 0;
const plat = platformKey(process.platform, process.arch)!, dist = join(tmp, "dist"), oldExe = join(tmp, win ? "old.exe" : "old");
const curExe = join(dist, "daemon", `doroko-daemon-${plat}${win ? ".exe" : ""}`);
mkdirSync(join(dist, "daemon"), { recursive: true });
if (existsSync(join(root, "dist", "web"))) cpSync(join(root, "dist", "web"), join(dist, "web"), { recursive: true });

const sandbox = (name: string) => {
  const home = join(tmp, name), local = join(home, "AppData", "Local"), xdg = join(home, ".config");
  const dir = win ? join(local, "Doroko") : process.platform === "darwin" ? join(home, "Library", "Application Support", "Doroko") : join(xdg, "doroko");
  const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: local, XDG_CONFIG_HOME: xdg, DOROKO_TASK: "DorokoUpdateCheckNoSuchTask", DOROKO_UNSUPERVISED: "1", DOROKO_TOKEN: "" } as Record<string, string>;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const exe = join(dir, exeName); copyFileSync(oldExe, exe);
  const status = () => { try { return JSON.parse(readFileSync(join(dir, "status.json"), "utf8")); } catch { return {}; } };
  const stop = async () => { const pid = status().pid; if (pid) try { process.kill(pid); } catch {} await Bun.sleep(800); };
  stops.push(() => { const pid = status().pid; if (pid) try { process.kill(pid); } catch {} });
  return { dir, exe, env, status, stop, pub: () => loadIdentity(dir).publicHex, start: () => { procs.push(Bun.spawn([exe, "run"], { env, cwd: tmp, stdout: "ignore", stderr: "ignore" })); },
    version: () => Bun.spawnSync([exe, "version"], { env }).stdout.toString().trim(), log: () => { try { return readFileSync(join(dir, "daemon.log"), "utf8").split("\n").slice(-12).join("\n"); } catch { return ""; } } };
};
const sign = async (key: CryptoKey, text: string) => Buffer.from(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(text))).toString("hex");

async function startServer(name: string, port: number, extra: Record<string, string>) {
  const B = `http://localhost:${port}`;
  if (name === "d1") { // it was upgraded from before 0.5.15, and still has what that version stored
    mkdirSync(join(tmp, name), { recursive: true });
    const old = new Database(join(tmp, name, "doroko-keys.db"), { create: true });
    old.run("CREATE TABLE account_keys (user_id TEXT PRIMARY KEY NOT NULL, root_pk TEXT NOT NULL UNIQUE, wrapped TEXT NOT NULL, revoked TEXT, created_at INTEGER NOT NULL)");
    old.run("CREATE TABLE devices (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, os TEXT NOT NULL, arch TEXT NOT NULL, version TEXT NOT NULL DEFAULT '', protocol INTEGER NOT NULL DEFAULT 1, idpk TEXT NOT NULL DEFAULT '', secret_hash TEXT NOT NULL)");
    old.close();
  }
  procs.push(Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, stdout: "ignore", stderr: "inherit", env: { ...process.env, DOROKO_DATA: join(tmp, name), DOROKO_PORT: String(port), DOROKO_PUBLIC_URL: B,
    DOROKO_DIST: dist, DOROKO_RELEASE_PUBKEYS: keys, DOROKO_RELEASE_PRIVATE_KEY: "", DOROKO_ALLOW_UNSIGNED_DAEMONS: "1", ...extra } }));
  await until(async () => { try { return (await fetch(B + "/")).status; } catch { return 0; } }, 15_000);
  const { client, cred, setup } = await prepareIdentity("check"), { root: rootKey } = setup;
  const post = (a: string, body: unknown) => fetch(`${B}/api/identity/${a}`, { method: "POST", headers: { origin: B, "content-type": "application/json" }, body: JSON.stringify(body) });
  const { nonce } = await (await post("challenge", {})).json() as { nonce: string };
  const r = await post("finish", { rootPk: cred.acct, nonce, cred, sig: await sign(client.priv, identityText(B, nonce, cred.acct, cred.pk)), create: true });
  if (!r.ok) throw new Error(await r.text());
  const signer = { root: cred.acct, pk: cred.pk, cred, sign: (t: string) => sign(client.priv, t) };
  const call = async (path: string, method = "GET", body?: unknown) => { const x = await fetch(await signedRequest(new Request(B + path, { method, headers: { origin: B, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), signer)); return { status: x.status, data: await x.json().catch(() => ({})) as any }; };
  const approve = async (dev: string, signed: SignedRelease, cliRequest?: string) => { const a = { v: 1 as const, dev, version: signed.manifest.version, release: releaseHash(signed), iat: Date.now() }; return { ...a, client: { cred, sig: await sign(client.priv, updateApprovalText(a, cliRequest)) } }; };
  /** Enrolls a sandboxed old daemon and pins it to this account (as pairing would, without the pairing itself). */
  const enroll = async (sb: ReturnType<typeof sandbox>) => {
    const token = /DOROKO_TOKEN='([^']+)'/.exec((await call("/api/enroll", "POST", { platform: "linux" })).data.command)![1]!;
    const e = Bun.spawnSync([sb.exe, "enroll", "--server", B], { env: { ...sb.env, DOROKO_TOKEN: token }, cwd: tmp });
    if (e.exitCode) throw new Error(e.stderr.toString());
    const dev = JSON.parse(readFileSync(join(sb.dir, "config.json"), "utf8")).deviceId as string;
    const pub = /[0-9a-f]{64}/;
    process.env.LOCALAPPDATA = sb.env.LOCALAPPDATA; process.env.XDG_CONFIG_HOME = sb.env.XDG_CONFIG_HOME; process.env.HOME = sb.env.HOME; process.env.USERPROFILE = sb.env.USERPROFILE;
    const pk = loadIdentity(sb.dir).publicHex; if (!pub.test(pk)) throw new Error("no identity");
    const body = { v: 1 as const, acct: cred.acct, kind: "device" as const, pk, dev, label: "check", iat: Date.now() };
    const dc: AccountCred = { ...body, sig: await sign(rootKey, credText(body)) };
    writeFileSync(join(sb.dir, "account.json"), JSON.stringify({ v: 1, acct: cred.acct, cred: dc }), { mode: 0o600 });
    return dev;
  };
  const device = async (id: string) => ((await call("/api/devices")).data as any[]).find((d) => d.id === id);
  /** A trusted browser of this account, over its own encrypted channel to the device. */
  const dash = (pub: () => string) => createEncryptedDashboardClient(B, signer, pub, async (dev, offer) => ({ cred, sig: await sign(client.priv, clientProofText(dev, "rpc", offer)) }));
  return { B, call, approve, enroll, device, signer, dash };
}

try {
  if (!(await Promise.all([compile(curExe), compile(oldExe, "0.0.1")])).every(Boolean)) throw new Error("could not build the daemons");
  const buf = readFileSync(curExe), sha256 = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
  const signed = signManifest({ version: DAEMON_VERSION, protocol: PROTOCOL_VERSION, minDaemonProtocol: PROTOCOL_VERSION, releaseSeq: 2, issuedAt: Date.now(), expiresAt: Date.now() + 3600_000, platforms: { [plat]: { sha256, size: buf.length } } }, "check-key", Buffer.from(relSk).toString("hex"));
  const otherRelease = signManifest({ ...signed.manifest, releaseSeq: 3 }, "check-key", Buffer.from(relSk).toString("hex"));
  writeFileSync(join(dist, "daemon", "manifest.sig.json"), JSON.stringify(signed));
  packBuild(join(dist, "daemon"), basename(curExe)); // as a deploy leaves it
  const port = 8900 + Math.floor(Math.random() * 90);
  const [strict, normal] = await Promise.all([startServer("d1", port, { DOROKO_MIN_DAEMON_PROTOCOL: String(PROTOCOL_VERSION + 1) }), startServer("d2", port + 100, {})]);

  // 1: refused as too old. It waits for approval, then updates by itself
  const waits = async () => {
    const sb = sandbox("h1"), id = await strict.enroll(sb);
    writeFileSync(join(sb.dir, "policy.json"), JSON.stringify({ updates: { auto: true } }));
    sb.start();
    const d = await until(async () => { const x = await strict.device(id); return x?.refused && x; }, 20_000);
    ok(d && !d.online, "a device that must update first shows as waiting for that");
    await Bun.sleep(4000);
    ok(sb.version() === "0.0.1" && /Approve the update/.test(sb.status().lastError), "it does not update by itself, and says why", sb.log());
    // the same device as a server from before 0.5.15 knew it, by a secret
    const secret = "s".repeat(43), old = new Database(join(tmp, "d1", "doroko-keys.db"));
    old.run("PRAGMA busy_timeout = 3000");
    old.query("INSERT INTO devices VALUES (?, ?, 'check', 'linux', 'x64', '0.0.1', 1, '', ?)").run(id, new Bun.CryptoHasher("sha256").update(strict.signer.root).digest("hex"), new Bun.CryptoHasher("sha256").update(secret).digest("hex"));
    old.close();
    const legacy = () => fetch(strict.B + "/api/device/release", { headers: { authorization: `Bearer ${id}.${secret}` } });
    ok((await legacy()).status === 403, "daemons that would install without asking get no release");
    const good = await strict.approve(id, signed), foreign = await normal.approve(id, signed), dash = strict.dash(() => sb.pub());
    const send = (approval: unknown) => dash.rpc(id, "daemon.update", { force: false, approval });
    ok((await send(foreign)).status !== 200, "another account's approval is refused");
    ok((await send(await strict.approve(id, otherRelease))).status !== 200, "an approval of another release is refused");
    ok((await strict.call(`/api/devices/${id}/update`, "POST", { approval: good })).status === 404, "the server takes no approvals");
    const sent = await send(good);
    ok(sent.status === 200 && sent.data.result?.updating === true, "the browser reaches it and hands it the owner's approval", JSON.stringify(sent));
    dash.close();
    ok(await until(() => sb.version() === DAEMON_VERSION, 90_000), "the device then updates by itself", sb.log());
  };
  // 2: approved from the browser, on the direct channel; the server keeps nothing for a device that is only switched off
  const later = async () => {
    const sb = sandbox("h2"), id = await normal.enroll(sb); sb.start();
    ok(await until(async () => (await normal.device(id))?.online, 20_000), "an older device with the same protocol still connects", sb.log());
    await Bun.sleep(3000);
    ok(sb.version() === "0.0.1", "and is not updated without approval");
    const approval = await normal.approve(id, signed);
    await sb.stop();
    await until(async () => !(await normal.device(id))?.online, 20_000);
    sb.start();
    ok(await until(async () => (await normal.device(id))?.online, 20_000), "it is back", sb.log());
    const dash = normal.dash(() => sb.pub());
    ok((await dash.rpc(id, "daemon.update", {})).status !== 200, "without an approval the device refuses");
    const sent = await dash.rpc(id, "daemon.update", { force: false, approval });
    ok(sent.status === 200 && sent.data.result?.updating === true, "the browser hands the approval it kept to the device itself", JSON.stringify(sent));
    ok(await until(() => sb.version() === DAEMON_VERSION, 45_000), "and it updates", sb.log());
    dash.close();
    ok(await until(async () => { const x = await normal.device(id); return x?.online && x.version === DAEMON_VERSION; }, 30_000), "and reconnects on the new version", sb.log());
    const again = normal.dash(() => sb.pub()), log = (await again.rpc(id, "activity.list", { limit: 50 })).data.result as { event: string }[];
    ok(["browser_connected", "update_approved", "update_success"].every((e) => log?.some((r) => r.event === e)), "the device's own security log says what happened", JSON.stringify(log));
    again.close();
  };
  // 3: a hostile server that holds the signing key: the release is validly signed, only the owner's yes is missing
  const hostile = async () => {
    const sb = sandbox("h3"), id = await normal.enroll(sb), bad = await normal.approve(id, otherRelease), answers = new Map<string, any>();
    let conns = 0, downloads = 0;
    const evil = Bun.serve({ port: 0, hostname: "localhost", fetch(req, srv) {
      const p = new URL(req.url).pathname;
      if (p === "/ws/device") return srv.upgrade(req) ? undefined : new Response("", { status: 400 });
      if (p === "/api/device/release") return Response.json({ ...signed.manifest, signed });
      if (p.startsWith("/dl/")) downloads++;
      return new Response(Bun.file(curExe));
    }, websocket: { open(ws) { ws.send(JSON.stringify({ t: "challenge", nonce: "n".repeat(43) })); }, message(ws, raw) {
      const m = JSON.parse(String(raw));
      if (m.t === "rpc_res") { answers.set(m.id, m); if (answers.size === 4) ws.close(); return; }
      if (m.t !== "hello") return;
      if (conns++) { ws.send(JSON.stringify({ t: "incompatible", minProtocol: 99, latest: DAEMON_VERSION, approval: bad })); return; }
      ws.send(JSON.stringify({ t: "welcome", lastSeq: 0, protocol: PROTOCOL_VERSION, version: DAEMON_VERSION, latest: DAEMON_VERSION }));
      for (const [rid, params] of Object.entries({ none: {}, force: { force: true }, bad: { approval: bad }, junk: { approval: "yes" } })) ws.send(JSON.stringify({ t: "rpc", id: rid, method: "daemon.update", params }));
    } } });
    const cf = join(sb.dir, "config.json"); writeFileSync(cf, JSON.stringify({ ...JSON.parse(readFileSync(cf, "utf8")), server: `http://localhost:${evil.port}` }));
    writeFileSync(join(sb.dir, "policy.json"), JSON.stringify({ updates: { auto: true, requireSignature: false } }));
    sb.start();
    ok(await until(() => answers.size === 4, 25_000) && [...answers.values()].every((a) => a.ok === false), "a hacked server with the signing key cannot start an update", JSON.stringify([...answers.values()]) + sb.log());
    ok(["none", "force", "bad"].every((k) => /trusted browsers/.test(answers.get(k)?.error)), "and the device says why");
    ok(await until(() => conns >= 2, 25_000), "nor by calling the device too old");
    await Bun.sleep(4000);
    ok(sb.version() === "0.0.1" && downloads === 0, "nothing was downloaded or installed", sb.log());
    evil.stop(true);
  };
  // 4: a real CLI command, with remote initiation disabled. Only a fresh browser signature can release it.
  const cli = async () => {
    const sb = sandbox("h4"), id = await normal.enroll(sb);
    const run = (...args: string[]) => Bun.spawnSync([sb.exe, ...args], { env: sb.env, cwd: tmp });
    writeFileSync(join(sb.dir, "policy.json"), JSON.stringify({ updates: { auto: true, requireSignature: false, allowRemote: false } }));
    ok(run("updates", "--auto", "on").exitCode !== 0 && run("updates", "--signed", "off").exitCode !== 0, "removed switches fail explicitly");
    sb.start();
    ok(await until(async () => (await normal.device(id))?.online, 20_000), "CLI test daemon connects", sb.log());
    ok(run("update", "--check").exitCode === 10 && !existsSync(join(sb.dir, "update-request.json")), "--check reports without requesting approval");
    let dash = normal.dash(() => sb.pub()); // what the device page does, on its own channel to the device
    const asked = async () => (await dash.rpc(id, "daemon.updateRequest", {}).catch(() => null))?.data?.result?.id as string | undefined;
    try {
      const start = (...args: string[]) => {
        const proc = Bun.spawn([sb.exe, "update", ...args], { env: sb.env, cwd: tmp, stdout: "pipe", stderr: "pipe" });
        procs.push(proc);
        return proc;
      };
      const proc = start();
      const cliRequest = await until(asked, 15_000);
      if (!cliRequest) throw new Error("CLI request missing, exit " + proc.exitCode);
      const send = (approval: unknown, request = cliRequest) => dash.rpc(id, "daemon.update", { cliRequest: request, approval });
      ok(proc.exitCode === null && sb.version() === "0.0.1", "CLI waits without installing");
      ok(!JSON.stringify((await normal.call("/api/devices")).data).includes(cliRequest), "the server hears nothing of the request");
      ok((await send(await normal.approve(id, signed))).status !== 200, "a remote approval cannot authorize the CLI");
      ok((await send(await normal.approve(id, otherRelease, cliRequest))).status !== 200, "CLI rejects another release");
      ok((await send(await strict.approve(id, signed, cliRequest))).status !== 200, "CLI rejects another account");
      const good = await normal.approve(id, signed, cliRequest);
      ok((await send(good)).status === 200, "a trusted browser approves on its own channel to the device");
      dash.close();
      const exit = await until(() => proc.exitCode !== null, 60_000);
      if (!exit) throw new Error("CLI update did not finish");
      ok(proc.exitCode === 0 && sb.version() === DAEMON_VERSION, "approved CLI installs and restarts", await new Response(proc.stderr).text() + sb.log());
      ok(await until(async () => { const d = await normal.device(id); return d?.online && d.version === DAEMON_VERSION; }, 20_000) && !existsSync(join(sb.dir, "update-approval.json")) && !existsSync(join(sb.dir, "update-request.json")), "updated CLI reconnects without leaving an approval behind", sb.log());
      ok(run("update", "--check").exitCode === 0, "--check reports up to date after installation");
      dash = normal.dash(() => sb.pub());
      ok((await send(good)).status !== 200, "a completed request cannot become an offline approval");
      ok(run("update", "--rollback").exitCode !== 0 && sb.version() === DAEMON_VERSION, "rollback cannot bypass approval");
      const force = start("--force");
      const next = await until(asked, 15_000);
      ok(next && next !== cliRequest && (await send(good, next)).status !== 200 && force.exitCode === null, "--force needs a new approval even for the same release");
      force.kill();
      await force.exited;
      ok(await until(async () => !(await asked()), 25_000), "cancelling the command clears its pending request");
      ok((await send(await normal.approve(id, signed, next), next)).status !== 200, "a cancelled request cannot be approved later");
      dash.close();
      await sb.stop();
      const alone = start("--force");
      ok(await alone.exited !== 0 && /doroko start/.test(await new Response(alone.stderr).text()), "without the daemon it says to start it");
    } finally { dash.close(); }
  };
  for (const r of await Promise.allSettled([waits(), later(), hostile(), cli()])) if (r.status === "rejected") ok(false, "scenario ran", (r.reason as Error).stack);
} finally {
  for (const s of stops) s();
  for (const p of procs) try { p.kill(); } catch {}
  await Bun.sleep(1000);
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
