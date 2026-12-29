// Run after build:web. A fresh Chromium profile loads the app, then reloads with the server stopped.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "../daemon/browsercdp.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-pwa-"));
process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = process.env.DOROKO_DATA = tmp;
const { SEC_HEADERS } = await import("../server/http.ts");
let updated = false;
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (updated && path === "/") {
      return new Response((await Bun.file("dist/web/index.html").text()).replace("<body>", '<body data-updated="yes">'), { headers: { ...SEC_HEADERS, "Content-Type": "text/html" } });
    }
    if (!/^\/[a-zA-Z0-9._-]*$/.test(path)) return new Response(null, { status: 404 });
    return new Response(Bun.file("dist/web" + (path === "/" ? "/index.html" : path)), { headers: SEC_HEADERS });
  },
});
let viewer;
try {
  viewer = await launch({ width: 900, height: 600 });
  const cdp = viewer.cdp;
  const t = await cdp.send<any>("Target.createTarget", { url: "about:blank" });
  const sid = (await cdp.send<any>("Target.attachToTarget", { targetId: t.targetId, flatten: true })).sessionId;
  await cdp.send("Page.enable", {}, sid); await cdp.send("Runtime.enable", {}, sid);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
  const ev = async (expr: string) => { const r = await cdp.send<any>("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 300)); return r.result?.value; };
  const until = async (expr: string, ms = 20_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await ev(expr)) return true; } catch {} await Bun.sleep(150); } return false; };
  await cdp.send("Page.navigate", { url: server.url.href + "#login" }, sid);
  if (!await until("!!navigator.serviceWorker?.controller", 10000)) throw new Error("Worker did not take control");
  const paths: string[] = await ev("caches.keys().then(async keys => (await (await caches.open(keys[0])).keys()).map(r => new URL(r.url).pathname))");
  if (!paths.includes("/index.html") || paths.some(p => p.startsWith("/api/"))) throw new Error("Unexpected cache contents");
  updated = true;
  await cdp.send("Page.reload", {}, sid);
  if (!await until("document.body.dataset.updated === 'yes' && document.querySelector('.login-card') !== null", 5000)) throw new Error("Normal reload served stale HTML");
  await server.stop(true);
  await cdp.send("Page.reload", {}, sid);
  if (!await until("!document.body.dataset.updated && document.body.textContent.includes('Create new account')", 5000)) throw new Error("Offline startup failed " + JSON.stringify(await ev("[location.href,document.body.innerText.slice(0,300)]")));
  console.log("Offline reload passed with", paths.length, "cached assets");
} finally {
  viewer?.stop();
  await server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
}
