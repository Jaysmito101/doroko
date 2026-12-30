// The first page in a real browser, as Doroko's server gives it and from a plain file host: the sample of the app (web/demo) opens in its frame,
// answers, leads to the sign-in, and can neither reach the network nor read what this browser keeps. Optional like ui-check.ts: without a browser it
// exits 0. SHOTS=<folder> keeps pictures.   bun scripts/landing-check.ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrowser, launch } from "../daemon/browsercdp.ts";

const root = join(import.meta.dir, ".."), exe = findBrowser();
if (!exe) { console.log("landing-check skipped: no Chrome/Edge/Chromium found (set DOROKO_BROWSER_PATH)"); process.exit(0); }
const tmp = mkdtempSync(join(tmpdir(), "doroko-landing-")), PORT = 13000 + Math.floor(Math.random() * 900), SITE = PORT + 1000, shots = process.env.SHOTS;
let passed = 0, failed = 0;
const ok = (c: unknown, name: string, detail: unknown = "") => { if (c) { passed++; console.log("PASS", name); } else { failed++; console.log("FAIL", name, typeof detail === "string" ? detail.slice(0, 900) : detail); } };
const wait = async (f: () => unknown, ms = 15_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await f()) return true; } catch { /* not yet */ } await Bun.sleep(80); } return false; };
if (shots) mkdirSync(shots, { recursive: true });

const env = { ...process.env, DOROKO_DIST: tmp, DOROKO_RELEASES: "", DOROKO_RELEASE_FILE: "" };
const builds = [[], ["--static"]].map((a) => Bun.spawn([process.execPath, "scripts/build-web.ts", ...a], { cwd: root, env, stdout: "ignore", stderr: "inherit" }));
if ((await Promise.all(builds.map((b) => b.exited))).some(Boolean)) process.exit(1);
const server = Bun.spawn([process.execPath, "server/index.ts"], { cwd: root, env: { ...env, DOROKO_DATA: join(tmp, "data"), DOROKO_PORT: String(PORT), DOROKO_PUBLIC_URL: `http://localhost:${PORT}` }, stdout: "ignore", stderr: "inherit" });
const files = Bun.serve({ port: SITE, hostname: "127.0.0.1", async fetch(req) { const p = new URL(req.url).pathname, f = Bun.file(join(tmp, "static") + (p === "/doroko/" ? "/index.html" : p.replace("/doroko", ""))); return p.startsWith("/doroko/") && await f.exists() ? new Response(f) : new Response("not found", { status: 404 }); } });
await wait(() => fetch(`http://localhost:${PORT}/`));

const mine = { l: process.env.LOCALAPPDATA, x: process.env.XDG_CONFIG_HOME };
process.env.DOROKO_BROWSER_PATH = exe; process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = join(tmp, "viewer"); // its PID file
const viewer = await launch({ width: 1280, height: 800 }), cdp = viewer.cdp;
process.env.LOCALAPPDATA = mine.l; process.env.XDG_CONFIG_HOME = mine.x;

/** A tab, and the sample's frame in it: a page of its own to the browser, or a context in the same one, as the browser likes. */
async function open(url: string, width: number, height: number, scheme: "light" | "dark") {
  const { browserContextId } = await cdp.send<any>("Target.createBrowserContext", {}), { targetId } = await cdp.send<any>("Target.createTarget", { browserContextId, url: "about:blank" });
  const sid = (await cdp.send<any>("Target.attachToTarget", { targetId, flatten: true })).sessionId as string, errors: string[] = [], asked: string[] = [];
  let sample: { sid: string; ctx?: string } | undefined;
  const watch = async (s: string) => { for (const d of ["Runtime", "Log", "Network", "Page"]) await cdp.send(d + ".enable", {}, s).catch(() => {}); };
  cdp.on((m, p: any, s) => {
    if (m === "Target.attachedToTarget" && s === sid && p.targetInfo.type === "iframe") { sample = { sid: p.sessionId }; void watch(p.sessionId); void cdp.send("Runtime.runIfWaitingForDebugger", {}, p.sessionId).catch(() => {}); }
    if (s !== sid && s !== sample?.sid) return;
    if (m === "Runtime.executionContextCreated" && s === sid && p.context.origin === "://" && p.context.auxData?.isDefault) sample = { sid, ctx: p.context.uniqueId };
    if (m === "Runtime.exceptionThrown") errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text);
    if (m === "Log.entryAdded" && ["security", "network"].includes(p.entry.source) && p.entry.level === "error") errors.push(p.entry.text + " " + (p.entry.url ?? ""));
    if (m === "Network.requestWillBeSent") asked.push(p.request.url);
  });
  await watch(sid);
  await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 }, sid);
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] }, sid);
  const run = async (expression: string, on: { sid: string; ctx?: string }) => { const r = await cdp.send<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, ...(on.ctx ? { uniqueContextId: on.ctx } : {}) }, on.sid); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
  await cdp.send("Page.navigate", { url }, sid);
  return {
    errors, asked, ev: (x: string) => run(x, { sid }), inside: (x: string) => { if (!sample) throw new Error("no frame yet"); return run(x, sample); },
    shot: async (name: string) => { if (shots) writeFileSync(join(shots, name + ".png"), Buffer.from((await cdp.send<any>("Page.captureScreenshot", { format: "png" }, sid)).data, "base64")); },
    close: () => cdp.send("Target.closeTarget", { targetId }),
  };
}
type Tab = Awaited<ReturnType<typeof open>>;
const shows = (t: Tab, s: string, ms?: number) => wait(() => t.inside(`document.body.innerText.includes(${JSON.stringify(s)})`), ms);
const words = (t: Tab) => t.inside("document.body.innerText.slice(0, 1500)").catch((e) => String(e));
const write = (t: Tab, s: string) => t.inside(`(() => { const b = document.querySelector(".agent-main textarea"); b.value = ${JSON.stringify(s)}; b.dispatchEvent(new Event("input", { bubbles: true })); return new Promise((done, fail) => { let n = 0; const go = () => { const all = [...document.querySelectorAll(".agent-main .composer-send:not(.stopping)")]; if (all[0] && !all[0].disabled) { all[0].click(); done(); } else if (++n > 60) fail(new Error("cannot send: " + JSON.stringify([...document.querySelectorAll(".agent-main textarea")].map((x) => [x.id, x.value, x.disabled, x === b])))); else setTimeout(go, 50); }; setTimeout(go, 80); }); })()`);
/** Every box that sticks out sideways would let the page scroll. */
const fits = (t: Tab) => t.ev("document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight");

async function check(kind: string, url: string, width: number, height: number, scheme: "light" | "dark") {
  const t = await open(url, width, height, scheme), as = `${kind} ${width < 600 ? "phone" : "desktop"} ${scheme}`, say = (s: string) => `${as}: ${s}`;
  ok(await shows(t, "Found it. Two requests"), say("the sample opens on a chat"), await words(t));
  await t.shot(as.replaceAll(" ", "-") + "-start");
  ok(await shows(t, "Both pass. The change is ready"), say("its last reply is written"), await words(t));
  ok(await wait(() => t.inside(`[...document.querySelectorAll("[role=option]")].some((o) => o.textContent.includes("Sherlock"))`)), say("and the message box shows who can be asked"), await words(t));
  ok(await wait(() => t.ev("document.querySelector('iframe').getBoundingClientRect().width === innerWidth")) && await t.inside("innerWidth") === width && !/No reply|since you left/.test(await words(t)), say("it fills the page"), await words(t));
  await Bun.sleep(300); await t.shot(as.replaceAll(" ", "-"));
  ok(await fits(t), say("nothing sticks out"));
  if (kind === "server" || width > 600) {
    await write(t, "@Moss do I need a server?");
    ok(await shows(t, "Moss joined") && await shows(t, "Neither can read your chats."), say("an agent that is called joins and answers"), await words(t));
    await write(t, "make the button blue");
    ok(await shows(t, "This is a sample, so nothing was sent"), say("anything else says that this is a sample"), await words(t));
    await shows(t, "watch the work here"); await Bun.sleep(700); await t.shot(as.replaceAll(" ", "-") + "-asked");
    await t.inside("[...document.querySelectorAll('[aria-label=\"Open a side thread\"]')].at(-1).click()");
    ok(await wait(() => t.inside("location.hash.includes('side=')")) && await wait(() => t.inside("document.querySelectorAll('.agent-main textarea').length >= 1 && !document.body.innerText.includes('unknown thread')")), say("a side thread opens"), await words(t));
    await t.inside("location.hash = '#/?new=1'"); await wait(() => t.inside("location.hash === '#/?new=1' && !!document.querySelector('.newchat textarea')")); await Bun.sleep(400); // (it reads its draft first)
   
    await write(t, "How do I start?");
    ok(await wait(() => t.inside("location.hash.startsWith('#/c/')")) && await shows(t, "Add a computer that has a coding agent"), say("a new chat can be started"), await words(t));
    await t.inside("location.hash = '#/'");
    ok(await shows(t, "Who can read my chats?"), say("the questions are in the list"), await words(t));
    await Bun.sleep(300); await t.shot(as.replaceAll(" ", "-") + "-list");
    ok(await wait(() => t.inside(`(() => { const a = [...document.querySelectorAll("a")].find((x) => x.textContent.includes("shop-release")); a?.click(); return !!a; })()`)) && await shows(t, "We release 2.4 on Friday"), say("a channel opens"), await words(t));
    ok(await shows(t, "that card is yours", 30_000), say("where the agents finish their work one after the other"), await words(t));
    await t.shot(as.replaceAll(" ", "-") + "-channel");
    await t.inside("document.querySelector('[aria-label^=\"Board,\"]').click()");
    ok(await wait(() => t.inside("document.querySelectorAll('.board-col.done .board-card').length === 5 && document.querySelectorAll('.board-col.todo .board-card').length === 1")), say("and its board shows it"), await words(t));
    await Bun.sleep(300); await t.shot(as.replaceAll(" ", "-") + "-board");
    await t.inside("[...document.querySelectorAll('.sheet button')].find((b) => /close/i.test(b.ariaLabel ?? b.textContent)).click()");
    await t.inside("location.hash = '#/personalities'");
    ok(await shows(t, "Juniper"), say("the agents have their page"), await words(t));
    await Bun.sleep(300); await t.shot(as.replaceAll(" ", "-") + "-agents");
    await t.inside("location.hash = '#/?dm=sherlock'");
    ok(await shows(t, "Good to have you here."), say("so do the chats with one of them"), await words(t));
    await t.inside("location.hash = '#/devices'");
    ok(await shows(t, "Not in this sample"), say("a page for real devices leads to the app"), await words(t));
  }
  const kept = await t.inside(`(async () => { const tries = { parent: () => parent.document.title, storage: () => Object.getOwnPropertyDescriptor(Window.prototype, "localStorage")?.get?.call(window) ?? (() => { throw 0; })(), cookies: () => document.cookie, keys: () => new Promise((y, n) => { const r = indexedDB.open("doroko"); r.onsuccess = y; r.onerror = n; }), caches: () => caches.keys(), net: () => fetch("https://example.com/"), own: () => fetch("./index.html"), socket: () => new Promise((y, n) => { const s = new WebSocket("wss://example.com"); s.onopen = y; s.onerror = n; }) }; const got = []; for (const [k, f] of Object.entries(tries)) try { await f(); got.push(k); } catch {} return got; })()`);
  ok(!kept.length, say("the frame reaches nothing of this browser's, and no network"), kept);
  const wrong = t.errors.filter((e) => !/example\.com|index\.html/.test(e)); // (those were tried above)
  ok(!wrong.length, say("no error, and the page's rules block nothing it needs"), wrong);
  const own = new URL(url).origin, away = t.asked.filter((u) => !u.startsWith(own) && !u.startsWith("data:") && !u.includes("example.com"));
  ok(!away.length, say("it asks nobody else for anything"), away);
  await t.inside("parent.postMessage('doroko:open', '*')");
  ok(await wait(() => t.ev("location.hash === '#login' && document.body.innerText.includes('Create new account')")), say("Open Doroko in the sample leads to the sign-in"), await t.ev("document.body.innerText"));
  await t.close();
}
try {
  const own = `http://localhost:${PORT}/`, site = `http://localhost:${SITE}/doroko/`;
  const only = process.argv[2]; // "phone": that one check alone, for a closer look
  if (only) await check("server", own, only === "phone" ? 390 : 1280, 844, "dark");
  else await Promise.all([check("server", own, 1280, 800, "light"), check("server", own, 390, 844, "dark"), check("static", site, 1280, 800, "dark"), check("static", site, 390, 844, "light")]);
  const h = await fetch(own + "demo.html"), csp = h.headers.get("content-security-policy") ?? "";
  ok(csp.startsWith("sandbox allow-scripts;") && csp.includes("frame-ancestors 'self'") && !csp.includes("connect-src"), "the server gives the sample no origin even when it is opened by itself", csp);
  ok((await fetch(own)).headers.get("x-frame-options") === "DENY", "and the app itself still opens in no frame");
  ok(!/demo/.test(await (await fetch(own + "sw.js")).text().then((s) => s.split("\n")[1]!)), "the offline copy of the app leaves the sample out");
} catch (e) { failed++; console.log("CRASH", e); }
finally {
  viewer.stop?.(); server.kill(); files.stop(true); await server.exited; await Bun.sleep(500);
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* still in use */ }
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
