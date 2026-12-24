import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import { configDir } from "./daemon/paths.ts";

/**
 * A Chromium-family browser (Edge, Chrome, Chromium, Brave) running headless on this device, driven over its DevTools protocol.
 * Every session gets a fresh, throw-away profile (no cookies, no history, no extensions) that is deleted when it ends. The debugging port is
 * on 127.0.0.1 with an unguessable path; the browser is killed (with its children) when the session ends or the daemon exits.
 */
export type BrowserChoice = { id: string; name: string; path: string };
export function findBrowsers(): BrowserChoice[] {
  const found: BrowserChoice[] = [];
  const add = (id: string, name: string, path: string | undefined) => { if (path && existsSync(path) && !found.some((b) => b.id === id)) found.push({ id, name, path }); };
  const env = process.env.DOROKO_BROWSER_PATH;
  add("custom", "Custom browser", env);
  const pf = process.env["ProgramFiles"] ?? "C:\\Program Files", pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", local = process.env.LOCALAPPDATA ?? "";
  const files = platform() === "win32" ? [
    join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"), join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    join(pf, "Google", "Chrome", "Application", "chrome.exe"), join(pf86, "Google", "Chrome", "Application", "chrome.exe"), join(local, "Google", "Chrome", "Application", "chrome.exe"),
    join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  ] : platform() === "darwin" ? [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ] : [];
  const identify = (p: string): [string, string] => /edge/i.test(p) ? ["edge", "Microsoft Edge"] : /brave/i.test(p) ? ["brave", "Brave"] : /chromium/i.test(p) ? ["chromium", "Chromium"] : ["chrome", "Google Chrome"];
  for (const f of files) { const [id, name] = identify(f); add(id, name, f); }
  if (platform() !== "win32" && platform() !== "darwin") for (const n of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable", "brave-browser"]) { const [id, name] = identify(n); add(id, name, Bun.which(n) ?? undefined); }
  return found;
}
export function findBrowser(): string | null { return findBrowsers()[0]?.path ?? null; }

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

/** A minimal DevTools protocol client: commands with answers, and events. */
export class Cdp {
  private id = 0;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(method: string, params: any, sessionId?: string) => void>();
  closed = false;
  onClose?: () => void;
  constructor(private ws: WebSocket) {
    ws.onmessage = (e) => {
      let m: any; try { m = JSON.parse(String(e.data)); } catch { return; }
      if (typeof m.id === "number") {
        const p = this.pending.get(m.id); if (!p) return;
        this.pending.delete(m.id); clearTimeout(p.timer);
        if (m.error) p.reject(new Error(String(m.error.message ?? "protocol error").slice(0, 200))); else p.resolve(m.result ?? {});
      } else if (typeof m.method === "string") for (const l of this.listeners) { try { l(m.method, m.params ?? {}, m.sessionId); } catch { /* one listener must not stop the others */ } }
    };
    ws.onclose = () => this.shut();
    ws.onerror = () => this.shut();
  }
  private shut() { if (this.closed) return; this.closed = true; for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("the browser closed")); } this.pending.clear(); this.onClose?.(); }
  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("the browser closed"));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); } catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e as Error); }
    });
  }
  on(fn: (method: string, params: any, sessionId?: string) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { try { this.ws.close(); } catch {} this.shut(); }
}

export type Launched = { cdp: Cdp; stop: () => void; exe: string };

const PID_FILE = () => join(configDir(), "browser-session.json");
const PROFILE_PREFIX = "doroko-browser-";

function killTree(pid: number) {
  try {
    if (platform() === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else { spawnSync("pkill", ["-KILL", "-P", String(pid)], { stdio: "ignore" }); try { process.kill(pid, "SIGKILL"); } catch {} }
  } catch { /* already gone */ }
}

/**
 * A browser left over from a daemon that died (the OS does not end child processes with their parent): end it, and delete profile folders that
 * were left behind. Called when the daemon starts.
 */
export function sweepLeftovers() {
  try {
    const j = JSON.parse(readFileSync(PID_FILE(), "utf8"));
    if (j && Number.isInteger(j.pid) && typeof j.dir === "string" && j.dir.includes(PROFILE_PREFIX)) {
      killTree(j.pid);
      try { rmSync(j.dir, { recursive: true, force: true }); } catch {}
    }
    rmSync(PID_FILE(), { force: true });
  } catch { /* nothing left over */ }
  try { // profiles older than a day that nothing refers to
    for (const n of readdirSync(tmpdir())) if (n.startsWith(PROFILE_PREFIX)) { const p = join(tmpdir(), n); try { if (Date.now() - statSync(p).mtimeMs > 86_400_000) rmSync(p, { recursive: true, force: true }); } catch {} }
  } catch { /* unreadable temp folder */ }
}

export async function launch(opts: { width: number; height: number; browser?: string }): Promise<Launched> {
  const choices = findBrowsers();
  const exe = opts.browser ? choices.find((b) => b.id === opts.browser)?.path : choices[0]?.path;
  if (opts.browser && !exe) throw new Error("The selected browser is no longer available on this device.");
  if (!exe) throw new Error("no Chromium-based browser was found on this device (install Microsoft Edge, Google Chrome or Chromium, or set DOROKO_BROWSER_PATH)");
  const dir = mkdtempSync(join(tmpdir(), PROFILE_PREFIX));
  const args = [
    "--headless=new","--ignore-certificate-errors-spki-list="+process.env.TEST_PIN, "--remote-debugging-port=0", `--user-data-dir=${dir}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-default-apps", "--disable-component-update",
    "--disable-background-networking", "--disable-breakpad", "--disable-translate", "--mute-audio", "--password-store=basic", "--use-mock-keychain",
    "--disable-features=Translate,MediaRouter,OptimizationHints", "--hide-crash-restore-bubble",
    `--window-size=${Math.round(opts.width)},${Math.round(opts.height)}`, "about:blank",
  ];
  // the browser keeps its own sandbox: nothing here turns it off
  const child: ChildProcess = spawn(exe, args, { stdio: "ignore", windowsHide: true });
  const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} try { rmSync(PID_FILE(), { force: true }); } catch {} };
  let stopped = false;
  const stop = () => { if (stopped) return; stopped = true; if (child.pid) killTree(child.pid); setTimeout(cleanup, 500); setTimeout(cleanup, 4000); };
  child.on("error", () => stop());
  try {
    if (child.pid) { mkdirSync(configDir(), { recursive: true, mode: 0o700 }); writeFileSync(PID_FILE(), JSON.stringify({ pid: child.pid, dir }), { mode: 0o600 }); }
    let port = 0, path = "";
    for (let i = 0; i < 150 && !port; i++) {
      await Bun.sleep(100);
      if (child.exitCode !== null) throw new Error("the browser exited at startup");
      const f = join(dir, "DevToolsActivePort");
      if (existsSync(f)) { const [p, pa] = readFileSync(f, "utf8").trim().split(/\r?\n/); if (/^\d+$/.test(p ?? "") && pa?.startsWith("/devtools/")) { port = Number(p); path = pa; } }
    }
    if (!port) throw new Error("the browser did not start in time");
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("could not connect to the browser")); setTimeout(() => reject(new Error("connecting to the browser timed out")), 10_000); });
    const cdp = new Cdp(ws);
    child.on("exit", () => { cdp.close(); stop(); });
    return { cdp, stop, exe };
  } catch (e) { stop(); throw e; }
}

