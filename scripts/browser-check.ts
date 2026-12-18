// End-to-end check of the dashboard's remote browser page: a real server, a real device daemon (with the browser switched on), and a real
// Chrome/Edge driving the real dashboard page: it opens a remote browser, shows a web app that runs on the device, clicks and types in it
// through the video element, and closes it. Optional like ui-check.ts: without a Chromium-based browser it says so and exits 0.
//   bun scripts/browser-check.ts
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrowser, launch } from "../daemon/browsercdp.ts";

const root = join(import.meta.dir, "..");
const viewerExe = findBrowser();
if (!viewerExe) { console.log("browser-check skipped: no Chrome/Edge/Chromium found (set DOROKO_BROWSER_PATH)"); process.exit(0); }
const ffmpeg = spawnSync(process.env.DOROKO_FFMPEG_PATH || "ffmpeg", ["-hide_banner", "-encoders"], { windowsHide: true });
if (ffmpeg.status !== 0 || !/\blibx264\b/.test(ffmpeg.stdout?.toString() ?? "")) {
  console.error("browser-check requires FFmpeg with libx264 (set DOROKO_FFMPEG_PATH if needed)");
  process.exit(1);
}
const tmp = mkdtempSync(join(tmpdir(), "doroko-bc-"));
const home = join(tmp, "home"); mkdirSync(home, { recursive: true });
const PORT = 9100 + Math.floor(Math.random() * 800), B = `http://localhost:${PORT}`;
let passed = 0, failed = 0;
const ok = (c: unknown, name: string, detail = "") => { if (c) { passed++; console.log("PASS", name); } else { failed++; console.log("FAIL", name, detail); } };
const procs: Bun.Subprocess[] = [];
const profilesBefore = readdirSync(tmpdir()).filter((n) => n.startsWith("doroko-browser-")).length;

process.env.DOROKO_ALLOW_UNSIGNED_DAEMONS = "1"; // this checkout has no signed release
process.env.DOROKO_DATA = join(tmp, "data"); process.env.DOROKO_PORT = String(PORT); process.env.DOROKO_PUBLIC_URL = B;
const { db } = await import(join(root, "server", "db.ts"));
db.query("INSERT INTO users (username,pw_hash,created_at) VALUES (?,?,?)").run("demo", await Bun.password.hash("correct-horse-battery", { algorithm: "argon2id" }), Date.now());
procs.push(Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, env: { ...process.env }, stdout: "ignore", stderr: "inherit" }));
for (let i = 0; i < 50; i++) { try { await fetch(B); break; } catch { await Bun.sleep(100); } }

// the device: USERPROFILE stays real (a browser needs it); only the Doroko config folders are the device's own
const dEnv: Record<string, string | undefined> = { ...process.env, HOME: home, LOCALAPPDATA: join(home, "AppData", "Local"), XDG_CONFIG_HOME: join(home, ".config") };
const polDir = process.platform === "win32" ? join(home, "AppData", "Local", "Doroko")
  : process.platform === "darwin" ? join(home, "Library", "Application Support", "Doroko") : join(home, ".config", "doroko");
mkdirSync(polDir, { recursive: true });
writeFileSync(join(polDir, "policy.json"), JSON.stringify({ browser: { enabled: true } }));
const login = await fetch(B + "/api/login", { method: "POST", headers: { origin: B, "content-type": "application/json" }, body: JSON.stringify({ username: "demo", password: "correct-horse-battery" }) });
const cookie = login.headers.get("set-cookie")!.split(";")[0]!; const csrf = (await login.json()).csrf;
const en = await (await fetch(B + "/api/enroll", { method: "POST", headers: { origin: B, cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify({ platform: "linux" }) })).json();
Bun.spawnSync([process.execPath, "daemon/main.ts", "enroll", "--server", B], { cwd: root, env: { ...dEnv, DOROKO_TOKEN: /'([^']+)'/.exec(en.command)![1]! } as any });
procs.push(Bun.spawn([process.execPath, "daemon/main.ts", "run"], { cwd: root, env: dEnv as any, stdout: "ignore", stderr: "inherit" }));
let online = false;
for (let i = 0; i < 80 && !online; i++) { const d = await (await fetch(B + "/api/devices", { headers: { cookie } })).json(); online = !!d[0]?.online; if (!online) await Bun.sleep(150); }
ok(online, "the device connects");

// a web app that runs on the device: a red page with a button that turns it green and a field whose text it shows
const app = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(`<title>device app</title><body style="margin:0;background:#ff0000">
  <button id=b style="position:absolute;left:10px;top:10px;width:200px;height:80px;font-size:24px" onclick="document.body.style.background='#00ff00'">make green</button>
  <input id=i style="position:absolute;left:10px;top:120px;width:300px;height:50px;font-size:28px" oninput="document.body.style.background= this.value === 'go' ? '#0000ff' : '#ff0000'"></body>`, { headers: { "content-type": "text/html" } }) });

let viewer: Awaited<ReturnType<typeof launch>> | undefined;
try {
  if (!online) throw new Error("The daemon did not come online");
  // Keep the viewer's browser PID file in its own test config directory.
  const viewerHome = join(tmp, "viewer");
  process.env.HOME = viewerHome;
  process.env.LOCALAPPDATA = join(viewerHome, "AppData", "Local");
  process.env.XDG_CONFIG_HOME = join(viewerHome, ".config");
  process.env.DOROKO_BROWSER_PATH = viewerExe;
  viewer = await launch({ width: 1280, height: 800 });
  const cdp = viewer.cdp;
  const t = await cdp.send<any>("Target.createTarget", { url: "about:blank" });
  const sid = (await cdp.send<any>("Target.attachToTarget", { targetId: t.targetId, flatten: true })).sessionId;
  await cdp.send("Page.enable", {}, sid); await cdp.send("Runtime.enable", {}, sid);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
  const ev = async (expr: string) => { const r = await cdp.send<any>("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 300)); return r.result?.value; };
  const until = async (expr: string, ms = 20_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await ev(expr)) return true; } catch {} await Bun.sleep(150); } return false; };
  const click = async (x: number, y: number) => { for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 }, sid); };
  const rectOf = async (sel: string) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null; })()`);

  // the first time with a device the page asks the person to compare its key fingerprint (a confirm dialog): answer it, and remember what it said
  const dialogs: string[] = []; let acceptDialogs = true;
  cdp.on((m, p, s) => { if (m === "Page.javascriptDialogOpening" && s === sid) { dialogs.push(String(p.message)); void cdp.send("Page.handleJavaScriptDialog", { accept: acceptDialogs }, sid); } });
  const deviceFp = /([0-9A-F]{4}( [0-9A-F]{4}){9})/.exec(Bun.spawnSync([process.execPath, "daemon/main.ts", "fingerprint"], { cwd: root, env: dEnv as any }).stdout.toString())?.[1] ?? "?";
  await cdp.send("Page.navigate", { url: B + "/" }, sid);
  ok(await until(`!!document.querySelector('#u')`), "the dashboard login page loads");
  await ev(`(() => { const set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); }; set(document.querySelector('#u'), 'demo'); set(document.querySelector('#p'), 'correct-horse-battery'); document.querySelector('form').requestSubmit(); })()`);
  ok(await until(`location.hash !== undefined && !document.querySelector('#u') && !!document.querySelector('.nav')`), "login works");
  await ev(`location.hash = '#/browser'`);
  ok(await until(`[...document.querySelectorAll('button')].some((b) => /open browser/i.test(b.textContent))`), "the Browser page loads and offers to open one");
  await ev(`(() => { const i = document.querySelector('#browser-address-start'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(`127.0.0.1:${app.port}`)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  ok(await until(`[...document.querySelectorAll('button')].some((b) => /open browser/i.test(b.textContent) && !b.disabled)`), "the button is enabled once the device is online and the live connection is up");
  await ev(`[...document.querySelectorAll('button')].find((b) => /open browser/i.test(b.textContent)).click()`);
  ok(await until(`!!document.querySelector('.browser-video')`, 15_000), "opening it shows the browser view");
  ok(await until(`true`) && (await (async () => { for (let i = 0; i < 100 && !dialogs.length; i++) await Bun.sleep(150); return dialogs.length === 1; })()), "the first time with this device the page asks the person to compare its key");
  ok(dialogs[0]?.includes(deviceFp) && /doroko fingerprint/.test(dialogs[0] ?? ""), "and shows exactly the fingerprint that `doroko fingerprint` prints on the device", dialogs[0]);
  const chooseBrowser = async () => {
    await until(`!!document.querySelector('#browser-choice, #browser-address:not(:disabled)')`, 15_000);
    await ev(`[...document.querySelectorAll('button')].find((b) => /open selected browser/i.test(b.textContent))?.click()`);
  };
  await chooseBrowser();
  const showingVideo = `(() => { const v = document.querySelector('.browser-video'); return v?.srcObject instanceof MediaStream && !!v.videoWidth && v.readyState >= 2 && !document.querySelector('.browser-wait'); })()`;
  if (!await until(showingVideo, 35_000)) throw new Error(await ev(`document.querySelector('.notice, [role=alert]')?.textContent`) || "The dashboard did not decode a WebRTC video track");
  ok(await ev(`!document.querySelector('.browser-stage canvas')`), "the dashboard displays a decoded WebRTC video track without a canvas");
  const px = `(() => {
    const v = document.querySelector('.browser-video');
    if (!(${showingVideo})) return null;
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const ctx = c.getContext('2d');
    ctx.drawImage(v, v.videoWidth - 20, v.videoHeight - 20, 1, 1, 0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  })()`;
  const isCol = (v: any, r: number, g: number, b: number) => Array.isArray(v) && Math.abs(v[0] - r) < 30 && Math.abs(v[1] - g) < 30 && Math.abs(v[2] - b) < 30;
  let col: any = null;
  for (let i = 0; i < 150 && !isCol(col, 255, 0, 0); i++) { col = await ev(px).catch(() => null); await Bun.sleep(200); }
  ok(isCol(col, 255, 0, 0), "the displayed remote page is red", JSON.stringify(col));
  ok(await until(`/device app/.test(document.querySelector('.browser-sub')?.textContent || '')`), "the page title is shown", await ev(`document.querySelector('.browser-sub')?.textContent`));
  // a click on the video reaches the remote page
  const rc = await rectOf(".browser-video");
  await click(rc.x + 100, rc.y + 50);
  for (let i = 0; i < 100 && !isCol(col, 0, 255, 0); i++) { col = await ev(px).catch(() => null); await Bun.sleep(150); }
  ok(isCol(col, 0, 255, 0), "a click on the picture clicks the page on the device (it turns green)", JSON.stringify(col));
  // keyboard: click the field, type "go" through the keyboard catcher
  await click(rc.x + 100, rc.y + 145);
  for (const ch of ["g", "o"]) for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: ch, code: "Key" + ch.toUpperCase(), windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), ...(type === "keyDown" ? { text: ch } : {}) }, sid);
  for (let i = 0; i < 100 && !isCol(col, 0, 0, 255); i++) { col = await ev(px).catch(() => null); await Bun.sleep(150); }
  ok(isCol(col, 0, 0, 255), "typing on the keyboard reaches the field on the device (it turns blue)", JSON.stringify(col));
  const videoWidth = await ev(`document.querySelector('.browser-video').videoWidth`);
  await ev(`document.querySelector('.browser-stage').style.width = '600px'`);
  const resizedWidth = await ev(`Math.floor(document.querySelector('.browser-stage').clientWidth / 2) * 2`);
  ok(resizedWidth !== videoWidth && await until(`document.querySelector('.browser-video')?.videoWidth === ${resizedWidth}`), "resizing the viewer changes the decoded video dimensions", `previous width ${videoWidth}, expected ${resizedWidth}`);
  ok(isCol(await ev(px), 0, 0, 255), "the resized video still displays the remote page");
  ok(await until(`document.querySelector('#browser-quality')?.textContent?.includes('Auto')`), "browser video starts in Auto quality");
  // Inject loss in the viewer's measurements. The device still changes the real FFmpeg stream over the existing WebRTC track.
  await ev(`(() => {
    const getStats = RTCPeerConnection.prototype.getStats;
    const stream = document.querySelector('.browser-video').srcObject;
    let lost = 0;
    window.checkBrowserTrack = () => document.querySelector('.browser-video').srcObject === stream;
    window.restoreBrowserStats = () => { RTCPeerConnection.prototype.getStats = getStats; };
    RTCPeerConnection.prototype.getStats = async function (...args) {
      const report = new Map(await getStats.apply(this, args));
      lost += 50000;
      for (const [id, entry] of report) {
        if (entry.type === 'inbound-rtp' && entry.kind === 'video') report.set(id, { ...entry, packetsLost: lost });
      }
      return report;
    };
  })()`);
  ok(await until(`(() => { const w = document.querySelector('.browser-video')?.videoWidth; return w > 0 && w < ${resizedWidth} && window.checkBrowserTrack(); })()`),
    "Auto lowers the decoded resolution on the same video track when the viewer reports loss");
  await ev(`window.restoreBrowserStats()`);
  // the server only relayed sealed messages: nothing of the page (its text, its title, the address) is in anything it stored or printed
  const stored = (() => { let all = ""; for (const f of readdirSync(join(tmp, "data"))) { try { all += require("node:fs").readFileSync(join(tmp, "data", f)).toString("latin1"); } catch {} } return all; })();
  ok(stored.includes("demo") && !stored.includes("make green") && !stored.includes("device app") && !stored.includes(`127.0.0.1:${app.port}`), "the server stored nothing of the page: no text, title or address");
  // close
  await ev(`[...document.querySelectorAll('button')].find((b) => /^close$/i.test(b.textContent.trim())).click()`);
  ok(await until(`!document.querySelector('.browser-video')`, 10_000), "closing it ends the view");
  await Bun.sleep(5000);
  ok(readdirSync(tmpdir()).filter((n) => n.startsWith("doroko-browser-")).length <= profilesBefore + 1, "the device's browser and its profile are gone (only the checker's own remains)");
  // ---- authentication of the device: what the page does when the key is not what it remembers, or the person says no ----
  const KEY = "doroko.devicekeys.v1";
  const pins = async () => JSON.parse((await ev(`localStorage.getItem(${JSON.stringify(KEY)})`)) ?? "{}");
  const idpkNow = Object.values(await pins())[0] as any;
  ok(!!idpkNow?.idpk && /^[0-9a-f]{64}$/.test(idpkNow.idpk), "after a yes, the browser remembers the device's key");
  const openAgain = async () => { await ev(`[...document.querySelectorAll('button')].find((b) => /open browser/i.test(b.textContent) && !b.disabled)?.click()`); };
  const sessionsSeen = async () => { for (let i = 0; i < 60; i++) { if (await ev(`!!document.querySelector('.browser-video')`) || await ev(`!!document.querySelector('.notice, [role=alert]')`)) break; await Bun.sleep(150); } };
  await ev(`location.hash = '#/devices'`); await Bun.sleep(300); await ev(`location.hash = '#/browser'`);
  ok(await until(`[...document.querySelectorAll('button')].some((b) => /open browser/i.test(b.textContent) && !b.disabled)`), "the page is ready for a second session");
  const askedBefore = dialogs.length;
  await openAgain();
  await chooseBrowser();
  ok(await until(`!!document.querySelector('.browser-video')`, 15_000) && dialogs.length === askedBefore, "a device whose key is remembered is not asked about again");
  ok(await until(showingVideo), "video plays after reopening");
  await ev(`[...document.querySelectorAll('button')].find((b) => /^close$/i.test(b.textContent.trim())).click()`); await until(`!document.querySelector('.browser-video')`, 10_000);
  // someone swaps the device's key (here: this browser's memory says a different key)
  await ev(`(() => { const p = JSON.parse(localStorage.getItem(${JSON.stringify(KEY)})); for (const k of Object.keys(p)) p[k].idpk = 'ab'.repeat(32); localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify(p)); })()`);
  await ev(`location.hash = '#/devices'`); await Bun.sleep(300); await ev(`location.hash = '#/browser'`);
  await until(`[...document.querySelectorAll('button')].some((b) => /open browser/i.test(b.textContent) && !b.disabled)`);
  await openAgain(); await sessionsSeen();
  ok(await until(`/not the one this browser remembers/.test(document.body.textContent)`, 15_000), "a device whose key is not the remembered one is refused, and the page says why");
  ok(await until(`[...document.querySelectorAll('button')].some((b) => /forget old key/i.test(b.textContent))`), "and offers to forget the old key on purpose");
  // forget it, then say NO to the fingerprint question: nothing is used, nothing is remembered
  await ev(`[...document.querySelectorAll('button')].find((b) => /forget old key/i.test(b.textContent)).click()`);
  acceptDialogs = false;
  ok(await until(`[...document.querySelectorAll('button')].some((b) => /open browser/i.test(b.textContent) && !b.disabled)`), "forgetting returns to the start");
  const asked2 = dialogs.length;
  await openAgain();
  ok(await until(`/did not confirm/.test(document.body.textContent)`, 15_000) && dialogs.length === asked2 + 1, "saying no to the fingerprint question means the session is not used");
  ok(Object.keys(await pins()).length === 0, "and nothing is remembered after a no");
  // and a yes works again
  acceptDialogs = true;
  await until(`[...document.querySelectorAll('button')].some((b) => /open browser/i.test(b.textContent) && !b.disabled)`);
  await openAgain();
  await chooseBrowser();
  ok(await until(`!!document.querySelector('.browser-video')`, 15_000), "after forgetting and agreeing, it works again");
  ok(await until(showingVideo), "video plays after accepting the fingerprint again");
  ok(Object.keys(await pins()).length === 1, "and the key is remembered again");
  await ev(`[...document.querySelectorAll('button')].find((b) => /^close$/i.test(b.textContent.trim())).click()`);
  await Bun.sleep(3000);
} catch (e) { failed++; console.log("FAIL (crash)", (e as Error).message); }
finally {
  try { viewer?.stop(); } catch {}
  app.stop(true);
  for (const p of procs) { try { p.kill(); } catch {} }
  await Bun.sleep(1500);
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
