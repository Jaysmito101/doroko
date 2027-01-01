import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handler, isOurs, pack, siteAddress, unpack } from "./localsite.ts";
import { probe } from "./native.ts";
import { SITE_PORT, sitePolicy } from "./policy.ts";
import { getKey, setKey } from "./policycli.ts";

const KEYS = ["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const, saved = KEYS.map((k) => process.env[k]), tmp = mkdtempSync(join(tmpdir(), "doroko-site-"));
beforeAll(() => { for (const k of KEYS) process.env[k] = tmp; });
afterAll(() => { KEYS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); rmSync(tmp, { recursive: true, force: true }); });

const text = (s: string) => new Uint8Array(Buffer.from(s));
const FILES = new Map([["index.html", text("<html><head><title>x</title></head></html>")], ["app-1.js", text("1")], ["icon.png", new Uint8Array([0, 255, 128])]]);
function serve(more: Partial<Parameters<typeof handler>[1]> = {}) {
  let port = 0;
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(FILES, { port: () => port, key: "k1", ...more }) });
  port = s.port!;
  return { port, at: siteAddress(port), stop: () => s.stop(true) };
}
/** With a Host and a path of our choosing, which fetch does not allow. */
const raw = (port: number, path: string, host: string, method = "GET") => new Promise<{ status: number; location: string | undefined }>((done, fail) =>
  request({ host: "127.0.0.1", port, path, method, headers: { host } }, (r) => { r.resume(); done({ status: r.statusCode!, location: r.headers.location }); }).on("error", fail).end());

test("a packed app comes out as it went in, and the same app always packs the same", () => {
  const p = pack(FILES);
  expect([...unpack(p)].sort()).toEqual([...FILES].sort());
  expect(pack(new Map([...FILES].reverse()))).toEqual(p);
});

test("it serves the app's files and nothing else, to requests that name this address", async () => {
  const s = serve();
  try {
    const page = await fetch(s.at + "/");
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(page.headers.get("access-control-allow-origin")).toBeNull();
    expect(new Uint8Array(await (await fetch(s.at + "/icon.png")).arrayBuffer())).toEqual(FILES.get("icon.png")!);
    const own = `127.0.0.1:${s.port}`;
    for (const path of ["/nope.js", "/../config.json", "/%2e%2e/config.json", "/..%5cconfig.json", "//etc/passwd", "/constructor", "/release.sig.json"]) expect((await raw(s.port, path, own)).status).toBe(404);
    for (const host of ["evil.example", `evil.example:${s.port}`, "127.0.0.1", `[::1]:${s.port}`]) expect((await raw(s.port, "/", host)).status).toBe(403);
    expect(await raw(s.port, "/app-1.js", `localhost:${s.port}`)).toEqual({ status: 308, location: s.at + "/" });
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) expect((await raw(s.port, "/", own, method)).status).toBe(405);
  } finally { s.stop(); }
});

test("the page says where this device gets Doroko from, and only an address can get in there", async () => {
  const page = async (from: { site?: string; releases?: string }) => { const s = serve({ from }); try { return await (await fetch(s.at + "/")).text(); } finally { s.stop(); } };
  expect(await page({ site: "https://doroko.example/", releases: "https://github.com/o/r/releases" }))
    .toContain('<meta name="doroko-site" content="https://doroko.example"><meta name="doroko-releases" content="https://github.com/o/r/releases"></head>');
  for (const bad of ["javascript:alert(1)", "http://doroko.example", '"><script>1</script>']) expect(await page({ site: bad })).not.toContain("meta");
  expect(await page({ site: "https://doroko.example/a'b&c" })).toContain("a&#39;b&#38;c");
});

test("the newest release is passed on, and when it cannot be had there is none", async () => {
  const a = serve({ release: async () => ({ manifest: 1 }) }), b = serve({ release: async () => { throw new Error("away"); } });
  try {
    expect(await (await fetch(a.at + "/release.sig.json")).json()).toEqual({ manifest: 1 });
    expect((await fetch(b.at + "/release.sig.json")).status).toBe(404);
  } finally { a.stop(); b.stop(); }
});

test("only the daemon that knows this run's secret counts as Doroko", async () => {
  const s = serve(), other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("a".repeat(64)) });
  try {
    expect(await isOurs(s.port, "k1")).toBe(true);
    expect(await isOurs(s.port, "k2")).toBe(false);
    expect(await isOurs(s.port, "")).toBe(false);
    expect(await isOurs(other.port!, "k1")).toBe(false);
    expect((await fetch(s.at + "/local-site?c=short")).status).toBe(400);
  } finally { s.stop(); void other.stop(true); }
});

test("it is off until the owner turns it on, and a port that makes no sense is not used", () => {
  expect(sitePolicy()).toEqual({ enabled: false, port: SITE_PORT });
  setKey("web.port", "28000"); setKey("web.enabled", "on");
  expect([getKey("web.enabled"), getKey("web.port")]).toEqual([true, 28000]);
  expect(() => setKey("web.port", "80")).toThrow();
  const dir = process.platform === "darwin" ? join(tmp, "Library/Application Support/Doroko") : join(tmp, process.platform === "win32" ? "Doroko" : "doroko");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "policy.json"), JSON.stringify({ web: { enabled: "yes", port: "27470; rm" } }) + "  ");
  expect(sitePolicy()).toEqual({ enabled: false, port: SITE_PORT });
});

test("the copy on this device may prove that it is on this device too", async () => {
  const p = probe("https://dashboard.example", () => "http://127.0.0.1:27470"), at = `http://127.0.0.1:${p.port}/${p.id}`, ask = (origin: string) => fetch(at, { headers: { origin } });
  expect((await ask("http://127.0.0.1:27470")).headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:27470");
  for (const o of ["http://127.0.0.1:27471", "http://localhost:27470", "null"]) expect((await ask(o)).status).toBe(403);
});
