import { testIdentity } from "./test-identity.ts";
// The network without its server, in a real browser: a real server, two real devices and a real Chrome/Edge. The server is stopped while the
// dashboard is open, the app is opened again without it, and last a browser that has no WebRTC goes through the server's relay.
// Run after build:web. Optional like ui-check.ts: without a Chromium-based browser it says so and exits 0.
//   bun scripts/network-check.ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrowser, launch } from "../daemon/browsercdp.ts";
import { DAEMON_VERSION as VERSION } from "../shared/version.ts";

const root = join(import.meta.dir, "..");
const exe = findBrowser();
if (!exe) { console.log("network-check skipped: no Chrome/Edge/Chromium found (set DOROKO_BROWSER_PATH)"); process.exit(0); }
const tmp = mkdtempSync(join(tmpdir(), "doroko-net-")), PORT = 9100 + Math.floor(Math.random() * 800), B = `http://localhost:${PORT}`;
let passed = 0, failed = 0;
const ok = (c: unknown, name: string, detail: unknown = "") => { if (c) { passed++; console.log("PASS", name); } else { failed++; console.log("FAIL", name, typeof detail === "string" ? detail.replace(/\s+/g, " ").slice(0, 700) : detail); } };
process.env.DOROKO_ALLOW_UNSIGNED_DAEMONS = "1"; process.env.DOROKO_TASK = "DorokoNetNoSuchTask";
process.env.DOROKO_DATA = join(tmp, "data"); process.env.DOROKO_PORT = String(PORT); process.env.DOROKO_PUBLIC_URL = B;
// a stand-in for Umami, to see what usage statistics say (server/usage.ts)
const counted: any[] = [];
const umami = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { counted.push(((await r.json()) as any).payload); return Response.json({ cache: "x" }); } });
process.env.DOROKO_UMAMI_URL = `http://127.0.0.1:${umami.port}`; process.env.DOROKO_UMAMI_WEBSITE = "00000000-0000-4000-8000-000000000000";
const procs: Bun.Subprocess[] = [];
const startServer = async () => {
  const p = Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, env: { ...process.env }, stdout: "ignore", stderr: "inherit" });
  procs.push(p);
  for (let i = 0; i < 80; i++) { try { await fetch(B); break; } catch { await Bun.sleep(100); } }
  return p;
};
let server = await startServer(), viewer: Awaited<ReturnType<typeof launch>> | undefined;
try {
  const { signedFetch, code, deviceCode, pinDevice, login } = await testIdentity(B);
  const ids: Record<string, string> = {};
  for (const name of ["alpha", "bravo"]) {
    const home = join(tmp, name);
    const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), XDG_CONFIG_HOME: join(home, ".config") } as Record<string, string>;
    const dir = process.platform === "win32" ? join(home, "AppData", "Local", "Doroko") : process.platform === "darwin" ? join(home, "Library", "Application Support", "Doroko") : join(home, ".config", "doroko");
    mkdirSync(join(home, "proj-" + name), { recursive: true }); mkdirSync(dir, { recursive: true });
    const en = await (await signedFetch(B + "/api/enroll", { method: "POST", headers: { origin: B, "content-type": "application/json" }, body: JSON.stringify({ platform: "linux" }) })).json();
    Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...env, DOROKO_TOKEN: /'([^']+)'/.exec(en.command)![1]! } });
    ids[name] = (await pinDevice(dir)).dev;
    writeFileSync(join(dir, "workspaces.json"), JSON.stringify([{ id: "ws" + name, name: "proj-" + name, path: join(home, "proj-" + name) }]));
    procs.push(Bun.spawn([process.execPath, "daemon/main.ts", "run"], { cwd: root, env, stdout: "ignore", stderr: "inherit" }));
  }
  const listed = async () => (await (await signedFetch(B + "/api/devices")).json()) as { id: string; name: string; online: boolean }[];
  for (let i = 0; i < 100 && (await listed()).filter((d) => d.online).length < 2; i++) await Bun.sleep(200);
  const devices = await listed(), alpha = devices.find((d) => d.id === ids.alpha)!, bravo = devices.find((d) => d.id === ids.bravo)!;
  ok(devices.length === 2 && devices.every((d) => d.online), "two devices connect", devices);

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
  // both go by this machine's name until they are given one, in the settings the devices share
  for (const [name, id] of Object.entries(ids).reverse()) {
    await go(`#/d/${id}`);
    ok(await until(says("proj-" + name)), `the page of ${name} loads over the direct channel`, await text());
    await ev(`document.querySelector('[aria-label="Rename device"]').click()`); await until(`!!document.querySelector('#rn')`);
    await ev(`(() => { const i = document.querySelector('#rn'); i.value = ${JSON.stringify(name)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`); await Bun.sleep(100);
    await ev(`document.querySelector('#rn').closest('form').requestSubmit()`);
    ok(await until(`!document.querySelector('#rn') && document.querySelector('.topbar-crumbs').innerText.includes(${JSON.stringify(name)})`), `${name} gets its name`, await text());
  }
  ok((await listed()).every((d) => !["alpha", "bravo"].includes(d.name)), "which the server never hears of");
  const both = `(async () => { const card = [...document.querySelectorAll('.machine')].map((m) => m.innerText).join(' '); return card.includes('alpha') && card.includes('bravo') && card.includes('v${VERSION}'); })()`;
  await go("#/devices");
  ok(await until(both), "the list shows both names", await text());
  await go(`#/d/${alpha.id}`); await until(says("proj-alpha"));
  let l = await links();
  ok(/^direct/.test(l.alpha ?? "") || await until(`[...document.querySelectorAll('.conn-what')].some((x) => /^direct/.test(x.textContent))`), "and the top bar says it is direct", l);

  // ---------- the network map: the server and what is connected to it ----------
  const openMap = async () => { await go("#/devices"); await until(both); await ev(`[...document.querySelectorAll('button')].find((b) => /network map/i.test(b.getAttribute('aria-label') ?? b.textContent)).click()`); return until(`!!document.querySelector('.nmap')`); };
  const closeMap = () => ev(`document.querySelector('.nmap').closest('[role=dialog]').querySelector('[aria-label="Close"]').click()`);
  await openMap();
  const uplinks = `[...document.querySelectorAll('.nconn-row[data-route="server"]')].map((r) => r.innerText)`;
  ok(await until(`document.querySelector('.nmap-server')?.innerText.includes('2 devices, 1 browser') && document.querySelector('.nmap-server').innerText.includes('${VERSION}')`), "the network map shows the server", await text());
  ok(await until(`${uplinks}.length === 3 && ${uplinks}.every((x) => / ms/.test(x) && /· for .* · from /.test(x))`, 15_000), "and for each of its connections how long, how far and from where", await ev(uplinks));
  await Bun.sleep(400); await shot("map");
  await closeMap();

  // ---------- the chat list ----------
  await go("#/");
  await until(`!!document.querySelector('.side-resize') && !!document.querySelector('.composer-box')`);
  const wide = (sel: string) => ev(`Math.round(document.querySelector('${sel}').getBoundingClientRect().width)`) as Promise<number>;
  const before = await wide(".agent-side"), edge = (await ev(`document.querySelector('.agent-side').getBoundingClientRect().right`)) as number;
  const mouse = (type: string, x: number, more = {}) => cdp.send("Input.dispatchMouseEvent", { type, x, y: 400, button: "left", ...more }, sid);
  await mouse("mousePressed", edge, { buttons: 1, clickCount: 1 }); for (const d of [30, 60, 100]) await mouse("mouseMoved", edge + d, { buttons: 1 });
  await mouse("mouseReleased", edge + 100, { clickCount: 1 });
  const after = await wide(".agent-side");
  ok(Math.abs(after - before - 100) <= 2, "the chat list is dragged wider", { before, after });
  await shot("chat-list");
  await cdp.send("Page.reload", {}, sid); await until(`!!document.querySelector('.side-resize')`);
  ok(await until(`Math.round(document.querySelector('.agent-side').getBoundingClientRect().width) === ${after}`, 5000), "and stays that wide", await wide(".agent-side"));
  await ev(`document.querySelector('.side-resize').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  ok(await wide(".agent-side") === before, "until it is double-clicked", await wide(".agent-side"));
  await go(`#/d/${alpha.id}`); await until(says("proj-alpha")); await links();

  // ---------- usage statistics ----------
  await go("#/account");
  ok(await until(says("Usage statistics")), "the account page says that usage is counted", await text());
  await ev(`[...document.querySelectorAll('h2')].find((h) => /usage statistics/i.test(h.textContent)).scrollIntoView({ block: "center" })`); await shot("usage");
  for (let i = 0; i < 80 && !counted.some((e) => e.url === "/account"); i++) await Bun.sleep(150);
  const names = new Set(counted.map((e) => e.name ?? e.url));
  ok(["/devices", "/device", "/chats", "/account", "Signed in", "Device added", "Device connected"].every((n) => names.has(n)), "pages, sign-ins and devices are counted", [...names]);
  ok(new Set(counted.map((e) => e.id)).size === 1 && counted.every((e) => /^[0-9a-f]{16}$/.test(e.id)), "under one ID for the account", counted.map((e) => e.id));
  ok(!Object.values(ids).concat("alpha", "bravo", "proj-").some((x) => JSON.stringify(counted).includes(x)), "and without device IDs or names", counted);
  await go(`#/d/${alpha.id}`); await until(says("proj-alpha"));

  // ---------- the server goes away while the app is open ----------
  server.kill(); await server.exited;
  ok(await until(says("Server unreachable"), 40_000), "with the server stopped the app says so and stays", await text());
  await shot("server-down");
  await openMap();
  ok(await until(says("The server does not answer"), 40_000) && await until(`!document.querySelector('.nconn-row[data-route="server"]')`), "the map says the server is away", await text());
  await shot("map-down"); await closeMap();
  await go(`#/d/${bravo.id}`);
  ok(await until(says("proj-bravo"), 20_000), "both devices still work without the server", await text());
  l = await links();
  ok(/direct/.test(l.alpha ?? "") && /direct/.test(l.bravo ?? ""), "over direct channels", l);

  // ---------- the app is opened again with the server still away ----------
  await go("#/devices");
  await cdp.send("Page.reload", {}, sid);
  ok(await until(says("Server unreachable"), 30_000), "opened again without the server, the app comes from this browser's copy", await text());
  ok(await until(both), "with the devices it knew, by their names", await text());
  await shot("reopened-offline");

  // ---------- back ----------
  server = await startServer();
  await go(`#/d/${bravo.id}`);
  ok(await until(`${says("proj-bravo")} && !${says("Server unreachable")}`, 60_000), "when the server is back everything loads by itself", await text());

  await go(`#/d/${alpha.id}`);
  await until(says("proj-alpha"));

  // ---------- no WebRTC at all: the server's relay, once it is turned on ----------
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.keptRtc = window.RTCPeerConnection; delete window.RTCPeerConnection;" }, sid);
  await cdp.send("Page.reload", {}, sid);
  await until(`!!document.querySelector('.topbar-conn.ok')`);
  ok(await until(says("does not support WebRTC"), 30_000) || !(await ev(says("proj-alpha"))), "without WebRTC and with the relay off, the device cannot be reached", await text());
  await go("#/account");
  await until(`document.querySelector('[aria-label="Relay through the Doroko server"] button')?.disabled === false`);
  await ev(`document.querySelector('[aria-label="Relay through the Doroko server"]').scrollIntoView({ block: "center" })`);
  await ev(`[...document.querySelectorAll('[aria-label="Relay through the Doroko server"] button')].find((b) => b.textContent === 'On').click()`);
  ok(await until(`document.querySelector('[aria-label="Relay through the Doroko server"] button').getAttribute('aria-pressed') === 'true'`), "the relay is turned on in the account settings", await text());
  await shot("relay-setting");
  await go(`#/d/${alpha.id}`);
  ok(await until(says("proj-alpha"), 20_000), "then the device loads through the server's relay", await text());
  l = await links();
  ok(await until(`[...document.querySelectorAll('.conn-what')].some((x) => /^server relay · \\d+ ms/.test(x.textContent))`, 10_000), "and the connection list says so, with how fast it is", await links());
  const sign = () => ev(`[...document.querySelectorAll('.conn-relayed, a.offline')].filter((x) => x.offsetParent !== null || getComputedStyle(x).position === 'fixed' && getComputedStyle(x).display !== 'none').map((x) => x.textContent.trim()).join('|')`);
  ok(await sign() === "Via server relay", "the top bar says it all the time", await sign());
  await shot("relayed");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sid); await Bun.sleep(300);
  ok(await sign() === "Via server relay", "and so does a phone", await sign());
  await shot("relayed-phone");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sid);

  // ---------- a direct path appears: the relay was only a stopgap ----------
  await ev(`window.RTCPeerConnection = window.keptRtc; dispatchEvent(new Event('online'))`);
  ok(await until(`[...document.querySelectorAll('.conn-what')].some((x) => /^direct/.test(x.textContent)) && !document.querySelector('.conn-relayed')`, 25_000), "once a direct path exists the tab moves over to it, and the sign goes", await links());
  ok(await ev(says("proj-alpha")), "with the page still there", await text());
  await cdp.send("Page.reload", {}, sid); // without WebRTC again
  await until(`!!document.querySelector('.conn-relayed')`); await links();

  // a restarted server knows this browser again once it signs in
  await (await login()).signedFetch(B + "/api/account/relay", { method: "POST", headers: { origin: B, "content-type": "application/json" }, body: JSON.stringify({ on: false }) });
  ok(await until(`![...document.querySelectorAll('.conn-what')].some((x) => /^server relay/.test(x.textContent))`, 10_000), "turning it off ends the channels at once", await links());
} catch (e) { failed++; console.log("CRASH", e); }
finally {
  viewer?.stop?.();
  for (const p of procs) p.kill();
  await Promise.all(procs.map((p) => p.exited));
  await Bun.sleep(800);
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
