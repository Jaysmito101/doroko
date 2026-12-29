import { testIdentity } from "./test-identity.ts";
import { testRelay } from "./test-relay.ts";
// Finding devices through relays, in a real browser: a real server, two real devices, a real Chrome/Edge and two relays of our own (nothing
// here contacts a public one). Relays are turned on in the settings, the server and then the relays go away, and a device is removed.
// Run after build:web. Optional like ui-check.ts: without a Chromium-based browser it says so and exits 0.
//   bun scripts/relay-check.ts
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrowser, launch } from "../daemon/browsercdp.ts";

const root = join(import.meta.dir, "..");
const exe = findBrowser();
if (!exe) { console.log("relay-check skipped: no Chrome/Edge/Chromium found (set DOROKO_BROWSER_PATH)"); process.exit(0); }
const tmp = mkdtempSync(join(tmpdir(), "doroko-relay-")), PORT = 10100 + Math.floor(Math.random() * 800), B = `http://localhost:${PORT}`;
let passed = 0, failed = 0;
const ok = (c: unknown, name: string, detail: unknown = "") => { if (c) { passed++; console.log(`PASS [${Math.round(performance.now() / 1000)}s]`, name); } else { failed++; console.log(`FAIL [${Math.round(performance.now() / 1000)}s]`, name, typeof detail === "string" ? detail.replace(/\s+/g, " ").slice(0, 700) : detail); } };
process.env.DOROKO_ALLOW_UNSIGNED_DAEMONS = "1"; process.env.DOROKO_TASK = "DorokoRelayNoSuchTask";
process.env.DOROKO_DATA = join(tmp, "data"); process.env.DOROKO_PORT = String(PORT); process.env.DOROKO_PUBLIC_URL = B;
const procs: Bun.Subprocess[] = [];
const startServer = async () => {
  const p = Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, env: { ...process.env }, stdout: "ignore", stderr: "inherit" });
  procs.push(p);
  for (let i = 0; i < 80; i++) { try { await fetch(B); break; } catch { await Bun.sleep(100); } }
  return p;
};
const one = testRelay(), two = testRelay(), take = (r: typeof one) => { r.down = true; r.kick(); };
let server = await startServer(), viewer: Awaited<ReturnType<typeof launch>> | undefined;
try {
  const { signedFetch, code, deviceCode, pinDevice, login } = await testIdentity(B);
  const ids: Record<string, string> = {}, dirs: Record<string, string> = {}, run: Record<string, () => Bun.Subprocess> = {}, up: Record<string, Bun.Subprocess> = {};
  for (const name of ["alpha", "bravo"]) {
    const home = join(tmp, name);
    const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), XDG_CONFIG_HOME: join(home, ".config") } as Record<string, string>;
    const dir = process.platform === "win32" ? join(home, "AppData", "Local", "Doroko") : process.platform === "darwin" ? join(home, "Library", "Application Support", "Doroko") : join(home, ".config", "doroko");
    mkdirSync(join(home, "proj-" + name), { recursive: true }); mkdirSync(dir, { recursive: true });
    const en = await (await signedFetch(B + "/api/enroll", { method: "POST", headers: { origin: B, "content-type": "application/json" }, body: JSON.stringify({ platform: "linux" }) })).json();
    Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...env, DOROKO_TOKEN: /'([^']+)'/.exec(en.command)![1]! } });
    ids[name] = (await pinDevice(dir)).dev;
    writeFileSync(join(dir, "workspaces.json"), JSON.stringify([{ id: "ws" + name, name: "proj-" + name, path: join(home, "proj-" + name) }]));
    dirs[name] = dir;
    run[name] = () => { const p = Bun.spawn([process.execPath, "--preload", "./scripts/no-lan.ts", "daemon/main.ts", "run"], { cwd: root, env, stdout: "ignore", stderr: "inherit" }); procs.push(p); return up[name] = p; };
    run[name]!();
  }
  const listed = async () => (await (await signedFetch(B + "/api/devices")).json()) as { id: string; name: string; online: boolean }[];
  for (let i = 0; i < 100 && (await listed()).filter((d) => d.online).length < 2; i++) await Bun.sleep(200);
  const devices = await listed(), alpha = devices.find((d) => d.id === ids.alpha)!, bravo = devices.find((d) => d.id === ids.bravo)!;
  ok(devices.length === 2 && devices.every((d) => d.online), "two devices connect", [devices, ...Object.values(dirs).map((d) => { try { return readFileSync(join(d, "daemon.log"), "utf8").slice(-500); } catch { return "no log"; } })]);

  process.env.DOROKO_BROWSER_PATH = exe;
  process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = join(tmp, "viewer"); // its PID file
  viewer = await launch({ width: 1280, height: 800 });
  const cdp = viewer.cdp;
  const t = await cdp.send<any>("Target.createTarget", { url: "about:blank" });
  const sid = (await cdp.send<any>("Target.attachToTarget", { targetId: t.targetId, flatten: true })).sessionId;
  await cdp.send("Page.enable", {}, sid); await cdp.send("Runtime.enable", {}, sid);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
  cdp.on((m, _p, s) => { if (m === "Page.javascriptDialogOpening" && s === sid) void cdp.send("Page.handleJavaScriptDialog", { accept: true }, sid); });
  const ev = async (expr: string) => { const r = await cdp.send<any>("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 300)); return r.result?.value; };
  const until = async (expr: string, ms = 25_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await ev(expr)) return true; } catch {} await Bun.sleep(150); } return false; };
  const text = () => ev("document.body.innerText.slice(0, 1500)").catch(() => "");
  const says = (s: string) => `document.body.innerText.toLowerCase().includes(${JSON.stringify(s.toLowerCase())})`;
  /** The connection list in the top bar: how this tab reaches each device. */
  const links = async () => {
    await ev(`document.querySelector('.conn-pop') || document.querySelector('.topbar-conn').click()`); await Bun.sleep(150);
    return Object.fromEntries((await ev(`[...document.querySelectorAll('.conn-row')].map((r) => [r.children[1].textContent, r.querySelector('.conn-what').textContent])`)) as [string, string][]);
  };
  const go = (hash: string) => ev(`location.hash = ${JSON.stringify(hash)}`);
  const shot = async (name: string) => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, name + ".png"), Buffer.from((await cdp.send<any>("Page.captureScreenshot", {}, sid)).data, "base64")); };

  await cdp.send("Page.navigate", { url: B + "/#login" }, sid);
  await until(says("Use recovery code"));
  await ev(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Use recovery code').click()`);
  await until(`!!document.querySelector('#code')`);
  await ev(`(() => { const i = document.querySelector('#device-code'); i.value = ${JSON.stringify(await deviceCode())}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await ev(`(() => { const i = document.querySelector('#code'); i.value = ${JSON.stringify(code)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await ev(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Restore identity').click()`);
  ok(await until(`!!document.querySelector('.nav')`), "this browser signs in", await text());
  const wait = async (f: () => unknown, ms = 20_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await Bun.sleep(100); } return false; };
  const press = (label: string, near = "document") => ev(`[...${near}.querySelectorAll('button')].reverse().find((b) => !b.disabled && b.textContent.trim() === ${JSON.stringify(label)}).click()`);
  const row = (url: string) => `[...document.querySelectorAll('.item')].find((r) => r.querySelector('.item-title')?.textContent === ${JSON.stringify(url.slice(5))})`;
  const via = (id: string, how: string, ms = 30_000) => go(`#/d/${id}`).then(() => until(`document.body.innerText.includes(${JSON.stringify("Met through " + how)})`, ms));
  const log = (name: string) => readFileSync(join(dirs[name]!, "daemon.log"), "utf8");
  const phone = async (name: string) => { await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sid); await Bun.sleep(400); await shot(name); await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sid); };
  for (const [name, id] of Object.entries(ids)) { await go(`#/d/${id}`); await until(says("proj-" + name)); }
  ok(await via(alpha.id, "the server"), "without relays, the device page says the server introduced the two", await text());

  // ---------- the settings ----------
  await go("#/account");
  const section = `[...document.querySelectorAll('h2')].find((h) => /finding devices/i.test(h.textContent))`;
  ok(await until(`document.querySelector('[aria-label="Find devices through"] [aria-pressed="true"]')?.textContent === 'Server only' && ${says("relay.primal.net")}`), "relays are off to begin with, with a list to start from", await text());
  await ev(`${section}.scrollIntoView()`); await shot("relays-off");
  for (const r of [one, two]) {
    await until(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Add relay' && !b.disabled)`); await press("Add relay"); await until(`!!document.querySelector('#meet-url')`);
    if (r === one) await shot("relays-add");
    await ev(`(() => { const i = document.querySelector('#meet-url'); i.value = ${JSON.stringify(r.url)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`); await Bun.sleep(100);
    await ev(`document.querySelector('#meet-url').closest('form').requestSubmit()`);
    ok(await until(`!document.querySelector('#meet-url') && !!${row(r.url)}`), "a relay is added", await text());
  }
  const named = (u: string) => `[...document.querySelectorAll('.item')].find((r) => r.querySelector('.item-title')?.textContent === '${u}')`, rm = (u: string) => `[...${named(u)}.querySelectorAll('button')].find((b) => b.textContent === 'Remove')`;
  for (const u of ["relay.primal.net", "nos.lol", "nostr.mom", "offchain.pub"]) { await until(`${rm(u)}.disabled === false`); await ev(`${rm(u)}.click()`); await until(`!${named(u)}`); }
  ok(await ev(`[...document.querySelectorAll('.item-title')].filter((x) => /127|\\.(net|lol|mom|pub)$/.test(x.textContent)).length`) === 2, "and the public ones are taken off the list", await text());
  ok(one.connections() + two.connections() === 0, "nothing has connected to a relay so far");
  await wait(() => /channel to .* \(set up by /.test(log("alpha") + log("bravo")), 45_000); // or one of them still asks for the other through the relays while the labels are counted
  await press("Relays first");
  ok(await wait(() => new Set(one.labels()).size === 6 && new Set(two.labels()).size === 6), "turned on, both devices watch both relays", [one.labels().length, two.labels().length]);
  ok(await until(`/\\d+ ms from your device/.test(${row(one.url)}.innerText)`, 15_000), "the settings say the relays work, and how fast", await text());
  await ev(`[...${row(two.url)}.querySelectorAll('button')].find((b) => b.textContent === 'Test').click()`);
  ok(await until(`/\\d+ ms from this browser/.test(${row(two.url)}.innerText)`, 15_000), "a relay can be tested from the browser", await text());
  await ev(`${section}.scrollIntoView()`); await shot("relays-on"); await phone("relays-on-phone");

  // ---------- relays first ----------
  const first = `127.0.0.1:`;
  await cdp.send("Page.reload", {}, sid); await until(`!!document.querySelector('.nav')`);
  ok(await via(alpha.id, first), "opened again, the device is met through a relay", await text());
  await shot("met-relay"); await phone("met-relay-phone");
  const all = JSON.stringify([one.seen, two.seen]);
  ok(one.seen.length > 0 && ![...Object.values(ids), "alpha", "bravo", "proj-", "e2e.", "candidate"].some((x) => all.includes(x)), "the relays see no names, ids or addresses in what they carry");

  // ---------- the server is gone ----------
  server.kill(); await server.exited;
  up.bravo!.kill(); await up.bravo!.exited;
  await Bun.sleep(500);
  const mark = log("alpha").length, bmark = log("bravo").length;
  await go(`#/d/${alpha.id}`);
  await cdp.send("Page.reload", {}, sid);
  ok(await until(`${says("proj-alpha")} && ${says("Server unreachable")}`, 45_000), "with the server gone, the app opens from this browser's copy and still reaches the device", await text());
  ok(await via(alpha.id, first), "through a relay", await text());
  run.bravo!();
  ok(await wait(() => /\(set up by 127\.0\.0\.1:/.test(log("alpha").slice(mark) + log("bravo").slice(bmark)), 60_000), "a device that starts meanwhile finds the other through a relay", log("bravo").slice(bmark).slice(-600));
  await go(`#/d/${bravo.id}`);
  ok(await until(says("proj-bravo"), 45_000), "and the browser reaches it as well", await text());
  await shot("server-gone");

  // ---------- one relay is gone ----------
  const port2 = Number(new URL(two.url).port);
  take(one);
  await cdp.send("Page.reload", {}, sid);
  ok(await via(alpha.id, "127.0.0.1:" + port2, 45_000), "with one relay down the other does it", await text());
  one.down = false; server = await startServer();
  await wait(async () => { try { return (await (await login()).signedFetch(B + "/api/devices")).ok; } catch { return false; } });
  await Bun.sleep(3000); // the devices come back to the server
  // ---------- a device is removed ----------
  ok(await wait(() => new Set(one.labels()).size === 6, 45_000), "the relays are back, and so are the devices on them", one.labels().length);
  const old = new Set(one.labels());
  await go(`#/d/${bravo.id}`); await until(says("Manage device"));
  await ev(`[...document.querySelectorAll('button, summary')].find((b) => b.textContent.includes('Manage device')).click()`); await until(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Remove from account')`);
  await press("Remove from account");
  ok(await wait(() => { const l = new Set(one.labels()); return l.size >= 3 && [...l].every((x) => !old.has(x)); }, 40_000), "after a device was removed there is a new secret, which only the other one has", [...new Set(one.labels())].map((x) => old.has(x)));
  // this browser may still have the old secret: then the server helps out once, and the device passes on the new one
  await cdp.send("Page.reload", {}, sid); await via(alpha.id, "", 45_000); await Bun.sleep(2000); await cdp.send("Page.reload", {}, sid);
  ok(await via(alpha.id, first), "and the browser got it too", await text());

  // ---------- off ----------
  await go("#/account"); await until(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Server only' && !b.disabled)`); await press("Server only");
  ok(await wait(() => !one.connections() && !two.connections(), 10_000), "turned off, everything leaves the relays", [one.connections(), two.connections()]);
  await press("Relays first");
  ok(await wait(() => one.labels().length && two.labels().length), "and on again, comes back");

  // ---------- no relay left ----------
  take(one); take(two);
  await cdp.send("Page.reload", {}, sid);
  ok(await via(alpha.id, "the server", 60_000), "with no relay left, the server is used although relays come first", await text());

} catch (e) { failed++; console.log("CRASH", e); }
finally {
  one.stop(); two.stop();
  viewer?.stop?.();
  for (const p of procs) p.kill();
  await Promise.all(procs.map((p) => p.exited));
  await Bun.sleep(800);
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
