import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-br-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; // (USERPROFILE stays: the browser itself needs the real one to start)
const { configDir } = await import("./paths.ts");
const { handleBrowserMessage, keyParams, normalizeUrl, openBrowser, parseViewer, closeAllBrowsers } = await import("./browser.ts");
const { findBrowser, findBrowsers, launch } = await import("./browsercdp.ts");
const { initiateKeyExchange } = await import("../shared/pqc.ts");
const log = { info() {}, warn() {}, error() {} } as any;
const setPolicy = async (p: object) => { mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "policy.json"), JSON.stringify(p)); await Bun.sleep(600); };
afterAll(async () => { closeAllBrowsers(); await Bun.sleep(1500); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; } try { rmSync(tmp, { recursive: true, force: true }); } catch { /* a browser still winding down holds a file: the temp folder goes later */ } });

test("addresses: only http and https, with sensible completion; everything else is refused", () => {
  expect(normalizeUrl("localhost:3000")).toBe("http://localhost:3000/");
  expect(normalizeUrl("localhost:3000/app?x=1")).toBe("http://localhost:3000/app?x=1");
  expect(normalizeUrl("192.168.0.5:8080")).toBe("http://192.168.0.5:8080/");
  expect(normalizeUrl("127.0.0.1")).toBe("http://127.0.0.1/");
  expect(normalizeUrl("example.com/path")).toBe("https://example.com/path");
  expect(normalizeUrl("http://example.com")).toBe("http://example.com/");
  expect(normalizeUrl("HTTPS://Example.com")).toBe("https://example.com/");
  expect(normalizeUrl("about:blank")).toBe("about:blank");
  for (const bad of ["file:///C:/Windows/win.ini", "chrome://settings", "edge://flags", "javascript:alert(1)", "data:text/html,<script>1</script>", "view-source:http://a.com", "ftp://x.com", "about:srcdoc", "blob:http://a/b",
    "", "   ", "two words", "http://user:pw@example.com", "http://", "x".repeat(2100), "http://a.com/\u0000"]) expect(() => normalizeUrl(bad)).toThrow();
  expect(() => normalizeUrl(5 as any)).toThrow();
});

test("what the viewer may send is strictly validated", () => {
  expect(parseViewer({ k: "hello", w: 1024, h: 700, dpr: 2, touch: true, url: "localhost:3000" })).toEqual({ k: "hello", w: 1024, h: 700, dpr: 2, touch: true, url: "localhost:3000" });
  expect(parseViewer({ k: "browsers" })).toEqual({ k: "browsers" });
  expect(parseViewer({ k: "hello", w: 1024, h: 700, browser: "edge" })).toMatchObject({ browser: "edge" });
  expect(parseViewer({ k: "hello", w: 1024, h: 700, browser: "../../arbitrary.exe" })).toBeNull();
  expect(parseViewer({ k: "mouse", t: "down", x: 10, y: 20, b: 2, bs: 2, c: 2, m: 8 })).toMatchObject({ k: "mouse", t: "down", b: 2, c: 2, m: 8 });
  expect(parseViewer({ k: "key", t: "down", key: "a", code: "KeyA", m: 0 })).toMatchObject({ key: "a" });
  expect(parseViewer({ k: "nav", to: "back" })).toEqual({ k: "nav", to: "back" });
  for (const bad of [null, 5, {}, { k: "hello", w: 10, h: 700 }, { k: "hello", w: 1024, h: 700, dpr: 9 }, { k: "mouse", t: "down", x: "1", y: 2 }, { k: "mouse", t: "fling", x: 1, y: 2 }, { k: "mouse", t: "move", x: 1, y: 2, b: 7 },
    { k: "key", t: "down", key: "", code: "KeyA" }, { k: "key", t: "down", key: "a", code: "Key A" }, { k: "text", s: "" }, { k: "text", s: "x".repeat(2001) }, { k: "text", s: "a\u0000" },
    { k: "nav", to: "teleport" }, { k: "nav", to: "url" }, { k: "ack", f: -1 }, { k: "quality", q: 5 }, { k: "eval", js: "alert(1)" }]) expect(parseViewer(bad as any)).toBeNull();
});

test("browser choices have unique identifiers and do not allow arbitrary executables", async () => {
  const choices = findBrowsers();
  expect(new Set(choices.map((b) => b.id)).size).toBe(choices.length);
  await expect(launch({ width: 800, height: 600, browser: "../../arbitrary.exe" })).rejects.toThrow("no longer available");
});

test("keys become what the browser's keyboard input wants", () => {
  expect(keyParams({ t: "down", key: "a", code: "KeyA", m: 0 })).toMatchObject({ type: "keyDown", text: "a", windowsVirtualKeyCode: 65 });
  expect(keyParams({ t: "up", key: "a", code: "KeyA", m: 0 })).toMatchObject({ type: "keyUp" });
  expect(keyParams({ t: "down", key: "Enter", code: "Enter", m: 0 })).toMatchObject({ type: "keyDown", text: "\r", windowsVirtualKeyCode: 13 });
  expect(keyParams({ t: "down", key: "ArrowLeft", code: "ArrowLeft", m: 0 })).toMatchObject({ type: "rawKeyDown", windowsVirtualKeyCode: 37 });
  expect(keyParams({ t: "down", key: "a", code: "KeyA", m: 2 })).toMatchObject({ type: "keyDown", commands: ["selectAll"] }); // ctrl+a: a shortcut, not the letter a
  expect((keyParams({ t: "down", key: "a", code: "KeyA", m: 2 }) as any).text).toBeUndefined();
  expect(keyParams({ t: "down", key: "5", code: "Digit5", m: 0 })).toMatchObject({ windowsVirtualKeyCode: 53, text: "5" });
});

const browser = findBrowser();
const live = browser ? test : test.skip;

/** The viewer side, played in-process: the real key exchange, sealed messages both ways, frames put back together. */
async function viewer() {
  const events: any[] = [];
  const session = "b".repeat(24);
  const kx = initiateKeyExchange();
  let pq: Awaited<ReturnType<typeof kx.finish>> | undefined;
  const frames: Buffer[] = []; const parts = new Map<number, Buffer[]>();
  const state = { url: "", title: "", canBack: false, canForward: false, viewport: null as any, browsers: [] as { id: string; name: string }[], errors: [] as string[], dialogs: [] as any[], exit: false };
  let ready!: () => void; const readyP = new Promise<void>((r) => (ready = r));
  const send = (m: any) => {
    events.push(m);
    if (m.event === "ready") { void kx.finish(m.e2e).then((s) => { pq = s; ready(); }); return; }
    if (m.event === "exit") { state.exit = true; return; }
    if (m.event === "error") { state.errors.push(m.message); ready(); return; }
    if (m.event === "e2e" && pq) void pq.decrypt("s", m).then((p: any) => {
      if (p.k === "frame") { const a = parts.get(p.f) ?? []; a[p.i] = Buffer.from(p.d, "base64"); parts.set(p.f, a); if (a.filter(Boolean).length === p.n) { frames.push(Buffer.concat(a)); parts.delete(p.f); void say({ k: "ack", f: p.f }); } }
      else if (p.k === "state") Object.assign(state, { url: p.url, title: p.title, canBack: p.canBack, canForward: p.canForward });
      else if (p.k === "viewport") state.viewport = p;
      else if (p.k === "browsers") state.browsers = p.browsers;
      else if (p.k === "error") state.errors.push(p.message);
      else if (p.k === "dialog") state.dialogs.push(p);
    });
  };
  const say = async (m: any) => { const env = await pq!.encrypt("c", m); handleBrowserMessage({ t: "terminal", session, action: "e2e", ...env } as any); };
  const open = () => openBrowser(log, { t: "terminal", session, action: "open", shell: "browser", cols: 80, rows: 24, e2e: kx.offer } as any, send);
  const waitFor = async (pred: () => boolean, ms = 15_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (pred()) return true; await Bun.sleep(100); } return false; };
  return { session, open, say, send, state, frames, events, waitFor, ready: readyP, close: () => handleBrowserMessage({ t: "terminal", session, action: "close" } as any) };
}
const profiles = () => readdirSync(tmpdir()).filter((n) => n.startsWith("doroko-browser-")).length;

live("refused unless the owner turned it on; then a real browser shows a real page, takes typing and clicks, follows links in the same tab, and leaves nothing behind", async () => {
  const seen: string[] = [];
  const web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => {
    const u = new URL(req.url);
    if (u.pathname === "/ev") { seen.push(u.search.slice(1)); return new Response("ok"); }
    if (u.pathname === "/two") return new Response("<title>page two</title><h1>two</h1>", { headers: { "content-type": "text/html" } });
    return new Response(`<title>page one</title><body style="margin:0"><input id=i style="position:absolute;left:20px;top:20px;width:300px;height:40px;font-size:24px" oninput="document.title='typed:'+this.value">
      <a id=l href="/two" target="_blank" style="position:absolute;left:20px;top:100px;font-size:28px">open two</a>
      <script>for (const t of ["mousedown","mouseup","click","focusin","keydown","input"]) addEventListener(t, (e) => fetch("/ev?" + t + ":" + (e.target.id || e.target.tagName)), true); alert('hi')</script></body>`, { headers: { "content-type": "text/html" } });
  } });
  const before = profiles();
  // 1. off by default
  await setPolicy({});
  let v = await viewer(); await v.open();
  expect(v.state.errors.join()).toMatch(/turned off.*doroko browser on/);
  // 2. read-only refuses too
  await setPolicy({ browser: { enabled: true }, readOnly: true });
  v = await viewer(); await v.open();
  expect(v.state.errors.join()).toMatch(/read-only/);
  // 3. on: a session
  await setPolicy({ browser: { enabled: true } });
  v = await viewer(); await v.open(); await v.ready;
  expect(v.events.find((e) => e.event === "ready")).toMatchObject({ shell: "browser" });
  const second = await viewer(); await second.open();
  expect(second.state.errors.join()).toMatch(/already has a remote browser open/);
  await v.say({ k: "browsers" });
  expect(await v.waitFor(() => v.state.browsers.length > 0)).toBe(true);
  expect(v.state.browsers).toEqual(findBrowsers().map(({ id, name }) => ({ id, name })));
  await v.say({ k: "hello", w: 800, h: 500, dpr: 1, touch: false, browser: v.state.browsers[0]!.id, url: `127.0.0.1:${web.port}/` });
  await v.waitFor(() => v.frames.length > 0 || v.state.errors.length > 0, 20_000);
  expect(v.state.errors).toEqual([]);                                                                   // (shows why, if it did not start)
  expect(v.frames.length).toBeGreaterThan(0);
  expect(v.frames[0]!.subarray(0, 3).toString("hex")).toBe("ffd8ff");                                   // a real JPEG, put back together from sealed chunks
  expect(await v.waitFor(() => v.state.title === "page one")).toBe(true);
  expect(v.state.url).toBe(`http://127.0.0.1:${web.port}/`);
  expect(v.state.viewport).toMatchObject({ w: 800, h: 500 });
  expect(await v.waitFor(() => v.state.dialogs.length > 0)).toBe(true);                                // the page's alert() was dismissed for it, and the viewer told
  // click into the field and type: it reaches the page
  await v.say({ k: "mouse", t: "move", x: 100, y: 40 });
  await v.say({ k: "mouse", t: "down", x: 100, y: 40, b: 0, bs: 1, c: 1 }); await v.say({ k: "mouse", t: "up", x: 100, y: 40, b: 0, bs: 0, c: 1 });
  for (const ch of ["h", "i"]) { await v.say({ k: "key", t: "down", key: ch, code: "Key" + ch.toUpperCase() }); await v.say({ k: "key", t: "up", key: ch, code: "Key" + ch.toUpperCase() }); }
  expect(await v.waitFor(() => v.state.title === "typed:hi")).toBe(true);
  expect(v.state.title).toBe("typed:hi");
  await v.say({ k: "text", s: " there" });
  expect(await v.waitFor(() => v.state.title === "typed:hi there")).toBe(true);
  // a link that opens a new window is shown in the same tab
  await v.say({ k: "mouse", t: "down", x: 60, y: 115, b: 0, bs: 1, c: 1 }); await v.say({ k: "mouse", t: "up", x: 60, y: 115, b: 0, bs: 0, c: 1 });
  expect(await v.waitFor(() => v.state.title === "page two", 20_000)).toBe(true);
  expect(await v.waitFor(() => v.state.canBack)).toBe(true);
  await v.say({ k: "nav", to: "back" });
  expect(await v.waitFor(() => v.state.title.startsWith("typed:") || v.state.title === "page one")).toBe(true);
  // addresses that are not web addresses are refused, and the session survives it
  await v.say({ k: "nav", to: "url", url: "file:///C:/Windows/win.ini" });
  expect(await v.waitFor(() => v.state.errors.some((e) => /not allowed/.test(e)))).toBe(true);
  await v.say({ k: "nav", to: "url", url: `127.0.0.1:${web.port}/two` });
  expect(await v.waitFor(() => v.state.title === "page two", 20_000)).toBe(true);
  // sealed messages that do not belong end the session; a normal close removes the browser and its profile
  v.close();
  expect(await v.waitFor(() => v.state.exit)).toBe(true);
  await Bun.sleep(5000);
  expect(profiles()).toBe(before);                                                                      // the throw-away profile is gone
  web.stop(true);
}, 120_000);

live("a message that does not authenticate ends the session and the browser", async () => {
  await setPolicy({ browser: { enabled: true } });
  const v = await viewer(); await v.open(); await v.ready;
  await v.say({ k: "hello", w: 500, h: 400, dpr: 1, touch: false });
  expect(await v.waitFor(() => v.frames.length > 0, 20_000)).toBe(true);
  handleBrowserMessage({ t: "terminal", session: v.session, action: "e2e", sid: "0123456789abcdef", seq: 99, iv: "AAAAAAAAAAAAAAAA", ct: "A".repeat(40) } as any);
  expect(await v.waitFor(() => v.state.exit)).toBe(true);
  await Bun.sleep(4000);
}, 60_000);
