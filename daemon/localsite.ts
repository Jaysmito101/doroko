import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { siteUrl } from "../shared/setup.ts";
import { writeAtomic } from "./atomicfile.ts";
import { appUrl, type Config, loadConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import { sitePolicy } from "./policy.ts";
import { isDev } from "./service.ts";
import { runningDaemon } from "./status.ts";
import { fetchRelease } from "./update.ts";

/**
 * The static version of the web app, served by this device to browsers on this device (`doroko web`). Off unless its owner turns it on here.
 *
 * It is files and nothing else: no chat, file or key of this device can be asked for through it. The app finds its devices and proves itself
 * to them as it does from any other address. So what matters is that nobody else gets to be this address, as the browser keeps the account's
 * key for it:
 * - 127.0.0.1 and never "localhost", which browsers also try as ::1, where another program could be listening at the same port;
 * - only requests that name this address (a page elsewhere cannot point its own name here), and no page of another origin may frame it;
 * - `doroko web` opens the browser only after whoever answers proved to know this run's secret, which only this user can read.
 */
export const PACK = "doroko-site.bin"; // made by scripts/build-daemon.ts
export type SiteFiles = Map<string, Uint8Array>;
/** What the app is told about where it came from: a device added from here looks for updates there, not at this address. */
export type From = { site?: string; releases?: string };
type State = { pid: number; port: number; key: string; error?: string };

const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml", png: "image/png", woff2: "font/woff2", woff: "font/woff", webmanifest: "application/manifest+json" };
const HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'self'; base-uri 'none'; object-src 'none'", // what the page may load is in the page (scripts/build-web.ts)
  "X-Content-Type-Options": "nosniff", "X-Frame-Options": "SAMEORIGIN", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-cache",
};
const CHALLENGE = /^[a-f0-9]{32}$/;
const answerTo = (key: string, challenge: string) => createHmac("sha256", key).update("doroko-local-site\0" + challenge).digest("hex");
const stateFile = () => join(configDir(), "localsite.json");
export const siteAddress = (port: number) => `http://127.0.0.1:${port}`;

export function pack(files: SiteFiles): Uint8Array {
  const all = Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : 1).map(([name, b]) => [name, Buffer.from(b).toString("base64")]));
  return Bun.gzipSync(Buffer.from(JSON.stringify(all)), { level: 9 });
}
export const unpack = (b: Uint8Array): SiteFiles =>
  new Map(Object.entries(JSON.parse(Buffer.from(Bun.gunzipSync(new Uint8Array(b))).toString("utf8")) as Record<string, string>).map(([name, v]) => [name, new Uint8Array(Buffer.from(v, "base64"))]));

/** The app this program was built with. Run from source: what the daemon's build packed last (or DOROKO_SITE_PACK), if anything. */
async function builtIn(): Promise<SiteFiles | null> {
  const own = Bun.embeddedFiles.find((f) => (f as Blob & { name?: string }).name?.endsWith(PACK));
  if (own) return unpack(new Uint8Array(await own.arrayBuffer()));
  const made = process.env.DOROKO_SITE_PACK || join(dirname(Bun.main), "../dist/site", PACK);
  return isDev && existsSync(made) ? unpack(readFileSync(made)) : null;
}

const attr = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function withFrom(index: Uint8Array, from: From): Uint8Array {
  const said = Object.entries(from).flatMap(([k, v]) => { const u = siteUrl(v); return u ? [`<meta name="doroko-${k}" content="${attr(u)}">`] : []; }).join("");
  return said ? Buffer.from(Buffer.from(index).toString("utf8").replace("</head>", () => said + "</head>")) : index;
}

export function handler(files: SiteFiles, o: { port: () => number; key: string; from?: From; release?: () => Promise<unknown> }) {
  const all = new Map(files), index = all.get("index.html");
  if (!index) throw new Error("the web app is missing from this build");
  all.set("index.html", withFrom(index, o.from ?? {}));
  const no = (status: number) => new Response(null, { status, headers: HEADERS });
  return async (req: Request): Promise<Response> => {
    const host = req.headers.get("host"), url = new URL(req.url);
    if (req.method !== "GET" && req.method !== "HEAD") return no(405);
    if (host === `localhost:${o.port()}`) return new Response(null, { status: 308, headers: { ...HEADERS, Location: siteAddress(o.port()) + "/" } });
    if (host !== `127.0.0.1:${o.port()}`) return no(403);
    if (url.pathname === "/local-site") {
      const c = url.searchParams.get("c") ?? "";
      return CHALLENGE.test(c) ? new Response(answerTo(o.key, c), { headers: { ...HEADERS, "Cache-Control": "no-store", "Content-Type": "text/plain" } }) : no(400);
    }
    if (url.pathname === "/release.sig.json") {
      const signed = await o.release?.().catch(() => undefined);
      return signed ? Response.json(signed, { headers: HEADERS }) : no(404);
    }
    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1), body = all.get(name);
    if (!body) return no(404);
    return new Response(req.method === "HEAD" ? null : new Uint8Array(body), { headers: { ...HEADERS, "Content-Type": TYPES[name.slice(name.lastIndexOf(".") + 1)] ?? "application/octet-stream" } });
  };
}

// ---------------- in the daemon ----------------
let server: ReturnType<typeof Bun.serve> | null = null;
/** The address this device's own copy has right now, or "": the app there may use what only works on this computer (daemon/native.ts). */
export const localOrigin = () => server ? siteAddress(server.port!) : "";

/** What a device added from here has to know, and the newest release as its owner's site or server has it. Devices check its signature themselves. */
function upstream(cfg: Config) {
  let kept: { at: number; v: Promise<unknown> } | undefined;
  const release = () => {
    if (!kept || Date.now() - kept.at > 30 * 60_000) {
      const mine = kept = { at: Date.now(), v: fetchRelease(cfg).then((r) => r.signed) };
      mine.v.catch(() => { if (kept === mine) kept = undefined; });
    }
    return kept.v;
  };
  return { from: { site: appUrl(cfg) || undefined, releases: cfg.releases } satisfies From, release };
}

/** Starts and stops it as its owner says (`doroko web`), without a restart. */
export function watch(logger: Logger) {
  const note = (s: State) => { try { writeAtomic(stateFile(), JSON.stringify(s)); } catch { /* `doroko web` then says that it did not start */ } };
  let failed = "", busy = false;
  const stop = () => { void server?.stop(true); server = null; rmSync(stateFile(), { force: true }); };
  const look = async () => {
    if (busy) return;
    busy = true;
    try {
      const { enabled, port } = sitePolicy();
      if (server && (!enabled || server.port !== port)) { stop(); logger.info("the web app is no longer served on this device"); }
      if (!enabled) { if (failed) { failed = ""; stop(); } return; }
      if (server) return;
      const key = randomBytes(32).toString("hex");
      try {
        const files = await builtIn();
        if (!files) throw new Error("this build of Doroko has no web app in it");
        server = Bun.serve({ hostname: "127.0.0.1", port, development: false, fetch: handler(files, { port: () => port, key, ...upstream(loadConfig()) }) });
        failed = ""; note({ pid: process.pid, port, key });
        logger.info(`the web app is served at ${siteAddress(port)}, to browsers on this device only`);
      } catch (e) {
        const used = (e as { code?: string }).code === "EADDRINUSE", error = used ? `another program uses port ${port}` : (e as Error).message;
        note({ pid: process.pid, port, key: "", error });
        if (failed !== error) logger.warn(`the web app cannot be served here: ${error}`);
        failed = error;
      }
    } finally { busy = false; }
  };
  void look();
  return setInterval(() => void look(), 1000);
}

// ---------------- in `doroko web` ----------------
/** Does whoever answers there know this run's secret? */
export async function isOurs(port: number, key: string): Promise<boolean> {
  const c = randomBytes(16).toString("hex"), want = Buffer.from(answerTo(key, c));
  try {
    const r = await fetch(`${siteAddress(port)}/local-site?c=${c}`, { redirect: "error", signal: AbortSignal.timeout(3000) }), got = Buffer.from((await r.text()).slice(0, 200));
    return r.ok && !!key && got.length === want.length && timingSafeEqual(got, want);
  } catch { return false; }
}
/** Waits for the running daemon to serve it; the address, once it proved to be the one answering there. */
export async function ready(port: number, ms = 8000): Promise<string> {
  for (const until = Date.now() + ms; ;) {
    const d = runningDaemon();
    if (!d) throw new Error("Doroko is not running on this device. Start it with: doroko start");
    let s: State | undefined;
    try { s = JSON.parse(readFileSync(stateFile(), "utf8")) as State; } catch { /* not yet */ }
    if (s?.pid === d.pid && s.port === port) {
      if (s.error) throw new Error(`${s.error}.${/uses port/.test(s.error) ? " Choose another one: doroko web --port <number>" : ""}`);
      if (await isOurs(port, s.key)) return siteAddress(port) + "/";
    }
    if (Date.now() > until) throw new Error("it did not start. See: doroko logs");
    await Bun.sleep(250);
  }
}
/** The person's own browser. The address is ours, never something typed. */
export function openBrowser(address: string): boolean {
  const cmd = process.platform === "win32" ? [join(process.env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", address]
    : process.platform === "darwin" ? ["/usr/bin/open", address] : process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? ["xdg-open", address] : null;
  if (!cmd) return false;
  try { Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref(); return true; } catch { return false; }
}
