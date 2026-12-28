import { VideoSender, encoderOrder, pipelineMemory, startVideoEncoder, type FrameFeed, type VideoOutput } from "./video.ts";
import type { Tier } from "../shared/desktopquality.ts";
import { validDesktopSdp, type TerminalDeviceMsg, type TerminalServerMsg } from "../shared/protocol.ts";
import { authFor } from "./dashauth.ts";
import { requireClient } from "./account.ts";
import { sessionIn } from "./activity.ts";
import { acceptKeyExchange, type PqSession, type PqAnswer, type PqEnvelope } from "../shared/pqc.ts";
import { Cdp, findBrowser, findBrowsers, launch, type Launched } from "./browsercdp.ts";
import type { Logger } from "./log.ts";
import { browserPolicy, ownerPolicy } from "./policy.ts";

/**
 * The remote browser: a headless browser on this device shown and driven from the dashboard.
 *
 * It rides on the dashboard's end-to-end encrypted terminal-session channel, opened with the special
 * shell name "browser". The viewer ALWAYS does the post-quantum key exchange for it (a page can show anything). What goes inside the envelopes:
 *   viewer -> device  browsers / hello / resize / mouse / key / text / nav / ping / videoOffer
 *   device -> viewer  browsers / state / viewport / dialog / error / ended / videoAnswer / videoError
 * The page is streamed over an encrypted H.264 WebRTC video track.
 * Off unless the owner turned it on here (`doroko browser on`); not while the device is read-only.
 */
export const SHELL_ID = "browser";
const IDLE_MS = 15 * 60_000, MAX_MS = 2 * 3600_000;

// ---------------- addresses ----------------
/** What a person typed in the address bar -> an http(s) URL, or an error. Never file:, chrome:, javascript:, data: and so on. */
export function normalizeUrl(input: unknown): string {
  if (typeof input !== "string") throw new Error("enter a web address");
  const t = input.trim();
  if (!t || t.length > 2000 || /[\x00-\x1f\x7f\s]/.test(t.replace(/\s+$/, ""))) throw new Error("that is not a web address");
  if (t === "about:blank") return t;
  let candidate = t;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(t);
  const looksLikeHostPort = /^[^/?#:]+:\d+(?:[/?#]|$)/.test(t) || /^\[[0-9a-f:.]+\]:\d+/i.test(t);
  if (scheme && !looksLikeHostPort) {
    if (!/^https?$/i.test(scheme[1]!)) throw new Error(`${scheme[1]}: addresses are not allowed (only http and https)`);
  } else {
    const host = /^(\[[^\]]+\]|[^/?#:]+)/.exec(t)?.[1] ?? "";
    const local = /^(localhost|\[::1\]|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)$/i.test(host) || /\.(local|lan|internal)$/i.test(host) || (looksLikeHostPort && !/\./.test(host));
    candidate = (local || looksLikeHostPort ? "http://" : "https://") + t;
  }
  let u: URL;
  try { u = new URL(candidate); } catch { throw new Error("that is not a web address"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http and https addresses are allowed");
  if (!u.hostname) throw new Error("that is not a web address");
  if (u.username || u.password) throw new Error("addresses with a user name or password are not allowed");
  return u.href;
}

// ---------------- what the viewer may send ----------------
export type Viewer =
  | { k: "hello"; w: number; h: number; dpr: number; touch: boolean; url?: string; browser?: string }
  | { k: "browsers" }
  | { k: "resize"; w: number; h: number }
  | { k: "mouse"; t: "move" | "down" | "up" | "wheel"; x: number; y: number; b: 0 | 1 | 2; bs: number; c: number; dx: number; dy: number; m: number }
  | { k: "key"; t: "down" | "up"; key: string; code: string; m: number }
  | { k: "text"; s: string }
  | { k: "nav"; to: "url" | "back" | "forward" | "reload" | "stop"; url?: string }
  | { k: "videoOffer"; sdp: string }
  | { k: "ping" };

const num = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const int = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null);

export function parseViewer(v: unknown): Viewer | null {
  if (!v || typeof v !== "object") return null;
  const m = v as Record<string, unknown>;
  switch (m.k) {
    case "hello": {
      const w = int(m.w, 200, 4000), h = int(m.h, 200, 4000), dpr = num(m.dpr ?? 1, 1, 3);
      const url = m.url === undefined ? undefined : typeof m.url === "string" ? m.url : null;
      const browser = m.browser === undefined ? undefined : typeof m.browser === "string" && /^(custom|edge|chrome|chromium|brave)$/.test(m.browser) ? m.browser : null;
      return w && h && dpr && url !== null && browser !== null && (m.touch === undefined || typeof m.touch === "boolean") ? { k: "hello", w, h, dpr, touch: m.touch === true, ...(url ? { url } : {}), ...(browser ? { browser } : {}) } : null;
    }
    case "browsers": return { k: "browsers" };
    case "resize": { const w = int(m.w, 200, 4000), h = int(m.h, 200, 4000); return w && h ? { k: "resize", w, h } : null; }
    case "mouse": {
      const x = num(m.x, -10, 10_000), y = num(m.y, -10, 10_000), b = m.b === undefined ? 0 : int(m.b, 0, 2), bs = m.bs === undefined ? 0 : int(m.bs, 0, 31), c = m.c === undefined ? 1 : int(m.c, 1, 3);
      const dx = m.dx === undefined ? 0 : num(m.dx, -5000, 5000), dy = m.dy === undefined ? 0 : num(m.dy, -5000, 5000), mods = m.m === undefined ? 0 : int(m.m, 0, 15);
      if (x === null || y === null || b === null || bs === null || c === null || dx === null || dy === null || mods === null) return null;
      return m.t === "move" || m.t === "down" || m.t === "up" || m.t === "wheel" ? { k: "mouse", t: m.t, x, y, b: b as 0 | 1 | 2, bs, c, dx, dy, m: mods } : null;
    }
    case "key": {
      const mods = m.m === undefined ? 0 : int(m.m, 0, 15);
      return (m.t === "down" || m.t === "up") && typeof m.key === "string" && m.key.length >= 1 && m.key.length <= 32 && typeof m.code === "string" && m.code.length <= 32 && !/[\x00-\x1f\x7f]/.test(m.key) && /^[A-Za-z0-9]*$/.test(m.code) && mods !== null
        ? { k: "key", t: m.t, key: m.key, code: m.code, m: mods } : null;
    }
    case "text": return typeof m.s === "string" && m.s.length >= 1 && m.s.length <= 2000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(m.s) ? { k: "text", s: m.s } : null;
    case "nav": {
      if (m.to === "url") return typeof m.url === "string" && m.url.length <= 2000 ? { k: "nav", to: "url", url: m.url } : null;
      return m.to === "back" || m.to === "forward" || m.to === "reload" || m.to === "stop" ? { k: "nav", to: m.to } : null;
    }
    case "videoOffer": return validDesktopSdp(m.sdp) ? { k: "videoOffer", sdp: m.sdp } : null;
    case "ping": return { k: "ping" };
  }
  return null;
}

// ---------------- keys ----------------
const VK: Record<string, number> = { Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17, AltLeft: 18, AltRight: 18, Pause: 19, CapsLock: 20, Escape: 27, Space: 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, MetaLeft: 91, MetaRight: 92,
  Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192, BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222 };
function vkOf(code: string): number {
  if (VK[code] !== undefined) return VK[code]!;
  let m = /^Key([A-Z])$/.exec(code); if (m) return m[1]!.charCodeAt(0);
  m = /^Digit(\d)$/.exec(code); if (m) return 48 + Number(m[1]);
  m = /^Numpad(\d)$/.exec(code); if (m) return 96 + Number(m[1]);
  m = /^F(\d{1,2})$/.exec(code); if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) return 111 + Number(m[1]);
  return 0;
}
const SHORTCUTS: Record<string, string[]> = { a: ["selectAll"], c: ["copy"], x: ["cut"], v: ["paste"], z: ["undo"], y: ["redo"] };

/** One key press or release as the browser's Input.dispatchKeyEvent wants it (text is entered with the key-down, as a real keyboard does). */
export function keyParams(k: { t: "down" | "up"; key: string; code: string; m: number }): Record<string, unknown> {
  const vk = vkOf(k.code);
  const printable = k.key.length === 1 && !(k.m & 6); // ctrl / meta turn a letter into a shortcut, not text
  const base: Record<string, unknown> = { key: k.key, code: k.code, modifiers: k.m, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  if (k.t === "up") return { ...base, type: "keyUp" };
  if (printable) return { ...base, type: "keyDown", text: k.key, unmodifiedText: k.key };
  if (k.key === "Enter") return { ...base, type: "keyDown", text: "\r", unmodifiedText: "\r" };
  if (k.m & 6 && k.key.length === 1) { const c = SHORTCUTS[k.key.toLowerCase()]; return { ...base, type: "keyDown", ...(c && !(k.m & 1) ? { commands: k.m & 8 && k.key.toLowerCase() === "z" ? ["redo"] : c } : {}) }; }
  return { ...base, type: "rawKeyDown" };
}

// ---------------- the session ----------------
type Emit = (m: TerminalDeviceMsg) => void;
const sessions = new Map<string, BrowserSession>();
let opening = false;

class BrowserSession {
  private launched?: Launched;
  private cdp?: Cdp;
  private page = "";           // CDP session id of the page we show
  private targetId = "";
  private tx: Promise<void> = Promise.resolve();
  private rx: Promise<void> = Promise.resolve();
  private closed = false;
  private viewport = { w: 1024, h: 700, dpr: 1, touch: false };
  private lastInput = Date.now(); private started = Date.now();
  private watchdog?: ReturnType<typeof setInterval>;
  private stateTimer?: ReturnType<typeof setTimeout>;
  private lastState = "";
  private statePoll?: ReturnType<typeof setInterval>;
  private dialogNotes = 0;
  private video?: VideoSender;
  private appliedViewport?: typeof this.viewport;
  private screencasting = false;
  private latestFrame?: Buffer;
  private frameListeners = new Set<() => void>();
  private readonly feed: FrameFeed = {
    latest: () => this.latestFrame,
    onFrame: (fn) => { this.frameListeners.add(fn); return () => { this.frameListeners.delete(fn); }; },
  };
  started_ = false;

  constructor(readonly id: string, private pq: PqSession, private emit: Emit, private logger: Logger) { this.watchdog = setInterval(() => this.tick(), 5000); }

  /** Seal and send a message to the viewer, in order. */
  private out(m: unknown) {
    if (this.closed && (m as { k?: string }).k !== "ended") return Promise.resolve();
    const run = async () => { const env = await this.pq.encrypt("s", m); this.emit({ t: "terminal", session: this.id, event: "e2e", ...env }); };
    const p = this.tx.then(run, run);
    this.tx = p.catch(() => {});
    return p;
  }

  /** An envelope from the viewer: decrypt in order, then act. Anything wrong ends the session. */
  receive(env: PqEnvelope) {
    const step = async () => {
      if (this.closed) return;
      let m: Viewer | null;
      try { m = parseViewer(await this.pq.decrypt("c", env)); } catch { return this.end("a message did not authenticate"); }
      if (!m) return this.end("the viewer sent something that is not allowed");
      try { await this.handle(m); } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (m.k === "hello") this.failVideo(message);
        else void this.out({ k: "error", message: message.slice(0, 200) });
      }
    };
    this.rx = this.rx.then(step, step);
  }

  private async handle(m: Viewer) {
    if (m.k !== "ping") this.lastInput = Date.now();
    switch (m.k) {
      case "browsers": { await this.out({ k: "browsers", video: true, browsers: findBrowsers().map(({ id, name }) => ({ id, name })) }); return; }
      case "hello": return this.start(m);
      case "ping": return;
      case "videoOffer": { if (this.page && !this.video) await this.startVideo(m.sdp); return; }
    }
    if (!this.started_ || !this.cdp) return;
    const cdp = this.cdp, page = this.page;
    switch (m.k) {
      case "resize": {
        if (m.w === this.viewport.w && m.h === this.viewport.h) return;
        this.viewport = { ...this.viewport, w: m.w, h: m.h };
        if (this.video) {
          try { await this.video.refresh(); }
          catch (error) { if (this.video) this.failVideo(error instanceof Error ? error.message : String(error)); }
        } else await this.applyViewport();
        return;
      }
      case "mouse": {
        const button = m.b === 2 ? "right" : m.b === 1 ? "middle" : "left";
        const base = { x: m.x, y: m.y, modifiers: m.m, buttons: m.bs };
        if (m.t === "move") await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...base, button: m.bs & 1 ? "left" : m.bs & 2 ? "right" : m.bs & 4 ? "middle" : "none" }, page);
        else if (m.t === "wheel") await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...base, button: "none", deltaX: m.dx, deltaY: m.dy }, page);
        else await cdp.send("Input.dispatchMouseEvent", { type: m.t === "down" ? "mousePressed" : "mouseReleased", ...base, button, clickCount: m.c }, page);
        return;
      }
      case "key": await cdp.send("Input.dispatchKeyEvent", keyParams(m), page); return;
      case "text": await cdp.send("Input.insertText", { text: m.s }, page); return;
      case "nav": return this.navigate(m);
    }
  }

  private async navigate(m: Extract<Viewer, { k: "nav" }>) {
    const cdp = this.cdp!, page = this.page;
    if (m.to === "url") { const url = normalizeUrl(m.url); await cdp.send("Page.navigate", { url }, page); return; }
    if (m.to === "reload") { await cdp.send("Page.reload", {}, page); return; }
    if (m.to === "stop") { await cdp.send("Page.stopLoading", {}, page); return; }
    const h = await cdp.send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory", {}, page);
    const i = h.currentIndex + (m.to === "back" ? -1 : 1);
    if (i >= 0 && i < h.entries.length) await cdp.send("Page.navigateToHistoryEntry", { entryId: h.entries[i]!.id }, page);
  }

  private async start(m: Extract<Viewer, { k: "hello" }>) {
    if (this.started_) return;
    this.started_ = true;
    this.viewport = { w: m.w, h: m.h, dpr: m.dpr, touch: m.touch };
    const url = m.url ? normalizeUrl(m.url) : "about:blank";
    const l = await launch({ width: m.w, height: m.h, browser: m.browser });
    if (this.closed) { l.stop(); return; }
    this.launched = l; this.cdp = l.cdp;
    l.cdp.onClose = () => this.end("the browser closed");
    l.cdp.on((method, params, sid) => this.onEvent(method, params, sid));
    const cdp = l.cdp;
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    try { await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" }); } catch { /* older builds: downloads still need a visible window */ }
    const t = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    this.targetId = t.targetId;
    const a = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    this.page = a.sessionId;
    await cdp.send("Page.enable", {}, this.page);
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, this.page).catch(() => {});
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.open = function(u){ if (u) { try { location.href = u; } catch (e) {} } return null; };" }, this.page).catch(() => {});
    await this.applyViewport();
    this.statePoll = setInterval(() => this.scheduleState(), 1000); // a page changing its own title is not always announced
    if (url !== "about:blank") await cdp.send("Page.navigate", { url }, this.page);
    this.logger.info(`remote browser started (${l.exe.split(/[\\/]/).pop()})`); // the pages visited are never logged
  }

  private async applyViewport() {
    const viewport = this.viewport;
    if (viewport === this.appliedViewport) return;
    const { w, h, dpr, touch } = viewport;
    await this.cdp!.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: dpr, mobile: touch }, this.page);
    this.appliedViewport = viewport;
    void this.out({ k: "viewport", w, h });
  }

  private async startCapture(tier: Tier, output: VideoOutput) {
    const cdp = this.cdp!;
    if (this.screencasting) {
      this.screencasting = false;
      await cdp.send("Page.stopScreencast", {}, this.page);
    }
    this.latestFrame = undefined;
    await this.applyViewport();
    output.signal.throwIfAborted();
    const { w, h, dpr } = this.appliedViewport!;
    const scale = Math.min(dpr, tier.maxWidth / w);
    this.screencasting = true;
    // JPEG, not PNG: Chrome makes a JPEG of a large page several times faster, and FFmpeg decodes it faster too. The quality is high
    // enough that the H.264 encoder, not the JPEG step, decides what the viewer sees.
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: tier.kbps >= 1500 ? 90 : 80, maxWidth: Math.round(w * scale), maxHeight: Math.round(h * scale) }, this.page);
    await this.firstFrame(output.signal); // the encoder's start-up timer then measures the encoder, not how long the page takes to paint
    const input = ["-f", "image2pipe", "-framerate", String(tier.fps), "-c:v", "mjpeg", "-i", "pipe:0"];
    let last: Error = new Error("No video encoder could start.");
    for (const encoder of await encoderOrder()) { // the same hardware encoder remote desktop uses, when this machine has one
      const key = `frames/${encoder}`;
      if (encoder !== "x264" && pipelineMemory.isBad(key)) continue;
      output.signal.throwIfAborted();
      try {
        const capture = await startVideoEncoder({ input, frames: this.feed }, tier, encoder, output);
        pipelineMemory.good("browser", key);
        return capture;
      } catch (error) {
        output.signal.throwIfAborted();
        last = error as Error;
        if (/FFmpeg was not found|Could not start FFmpeg/.test(last.message)) throw last;
        if (encoder !== "x264") { pipelineMemory.bad(key); this.logger.info(`remote browser encoder ${encoder} did not start; trying the next`); }
      }
    }
    throw last;
  }

  private firstFrame(signal: AbortSignal) {
    if (this.latestFrame) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(t); this.frameListeners.delete(done); signal.removeEventListener("abort", done); if (signal.aborted) reject(signal.reason); else resolve(); };
      const t = setTimeout(done, 10_000); // a page that never paints still gets a (blank) stream, and the encoder reports what it can
      this.frameListeners.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private onEvent(method: string, p: any, sid?: string) {
    if (this.closed) return;
    if (method === "Page.screencastFrame" && sid === this.page) {
      void this.cdp?.send("Page.screencastFrameAck", { sessionId: p.sessionId }, this.page).catch(() => {}); // the browser keeps producing; we send only the newest
      if (this.screencasting) { this.latestFrame = Buffer.from(p.data, "base64"); for (const f of [...this.frameListeners]) f(); }
    } else if (method === "Target.targetInfoChanged") {
      const ti = p.targetInfo;
      if (ti?.targetId === this.targetId) this.scheduleState();
      else if (ti?.type === "page" && typeof ti.url === "string" && /^https?:/i.test(ti.url)) { // a page opened a new window: show it here instead
        void this.cdp?.send("Page.navigate", { url: ti.url }, this.page).catch(() => {});
        void this.cdp?.send("Target.closeTarget", { targetId: ti.targetId }).catch(() => {});
      }
    } else if ((method === "Page.frameStartedLoading" || method === "Page.frameStoppedLoading" || method === "Page.navigatedWithinDocument" || method === "Page.frameNavigated") && sid === this.page) this.scheduleState();
    else if (method === "Page.javascriptDialogOpening" && sid === this.page) {
      const accept = p.type === "alert" || p.type === "beforeunload"; // nothing the page asks can hold the session hostage: confirm and prompt are declined
      if (this.dialogNotes++ < 20) void this.out({ k: "dialog", type: String(p.type).slice(0, 20), message: String(p.message ?? "").slice(0, 300), accepted: accept });
      void this.cdp?.send("Page.handleJavaScriptDialog", { accept }, this.page).catch(() => {});
    }
  }

  private scheduleState() {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(async () => {
      this.stateTimer = undefined;
      if (this.closed || !this.cdp) return;
      try {
        const [info, hist] = await Promise.all([
          this.cdp.send<{ targetInfo: { url: string; title: string } }>("Target.getTargetInfo", { targetId: this.targetId }),
          this.cdp.send<{ currentIndex: number; entries: unknown[] }>("Page.getNavigationHistory", {}, this.page),
        ]);
        const st = { k: "state", url: String(info.targetInfo.url ?? "").slice(0, 2000), title: String(info.targetInfo.title ?? "").slice(0, 300), canBack: hist.currentIndex > 0, canForward: hist.currentIndex < hist.entries.length - 1 };
        const key = JSON.stringify(st);
        if (key !== this.lastState) { this.lastState = key; await this.out(st); } // only a change is worth a message
      } catch { /* the next change reports again */ }
    }, 100);
  }

  private stopVideo() {
    const video = this.video;
    this.video = undefined;
    this.screencasting = false;
    this.latestFrame = undefined;
    video?.stop();
  }

  private async startVideo(sdp: string) {
    let video: VideoSender | undefined;
    const fail = (reason: string) => { if (!this.closed && this.video === video) this.failVideo(reason); };
    try {
      const sender = video = this.video = new VideoSender((tier, output) => this.startCapture(tier, output), fail, () => encoderOrder());
      const { pc } = sender;
      pc.onDataChannel.subscribe((channel) => { if (!sender.attachControl(channel)) channel.close(); });
      pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") fail("The WebRTC video connection failed."); };
      const answer = await sender.answer(sdp);
      if (this.video === sender) await this.out({ k: "videoAnswer", sdp: answer });
    } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
  }

  private failVideo(message: string) {
    this.stopVideo();
    const close = () => this.end("video failed");
    void this.out({ k: "videoError", message: message.slice(0, 300) }).then(close, close);
  }

  private tick() {
    const now = Date.now();
    if (now - this.lastInput > IDLE_MS) void this.out({ k: "ended", reason: "closed after 15 minutes without use" }).then(() => this.end("idle"));
    else if (now - this.started > MAX_MS) void this.out({ k: "ended", reason: "closed after 2 hours" }).then(() => this.end("time limit"));
  }

  /** End the session: the browser, its profile and the viewer's channel all go. */
  end(reason: string) {
    if (this.closed) return;
    this.closed = true;
    sessions.delete(this.id);
    clearInterval(this.watchdog); clearInterval(this.statePoll); clearTimeout(this.stateTimer);
    this.stopVideo();
    try { this.cdp?.close(); } catch {}
    try { this.launched?.stop(); } catch {}
    this.logger.info(`remote browser ended (${reason})`);
    this.emit({ t: "terminal", session: this.id, event: "exit", code: 0 });
  }
}

// ---------------- entry points (daemon/terminal.ts hands browser sessions here) ----------------
const fail = (send: Emit, id: string, message: string) => send({ t: "terminal", session: id, event: "error", message: message.slice(0, 500) });
export const isBrowserSession = (id: string) => sessions.has(id);

export async function openBrowser(logger: Logger, msg: Extract<TerminalServerMsg, { action: "open" }>, send: Emit) {
  if (!browserPolicy().enabled) return fail(send, msg.session, "The remote browser is turned off on this device. Turn it on there with: doroko browser on");
  if (ownerPolicy().readOnly) return fail(send, msg.session, "The remote browser is disabled while this device is read-only.");
  if (!msg.e2e) return fail(send, msg.session, "The remote browser needs an encrypted session: reload the dashboard and try again.");
  try { requireClient(msg.client, "terminal", msg.e2e); sessionIn("Remote browser", msg.client); } catch (e) { return fail(send, msg.session, (e as Error).message); }
  if (sessions.size > 0 || opening) return fail(send, msg.session, "This device already has a remote browser open. Close it first.");
  if (!findBrowser()) return fail(send, msg.session, "No Chromium-based browser was found on this device. Install Microsoft Edge, Google Chrome or Chromium there (or set DOROKO_BROWSER_PATH).");
  opening = true;
  let answer: PqAnswer, pq: PqSession;
  try { const kx = await acceptKeyExchange(msg.e2e); answer = kx.answer; pq = kx.session; }
  catch (e) { opening = false; return fail(send, msg.session, e instanceof Error ? e.message : "Could not establish the encrypted session."); }
  const s = new BrowserSession(msg.session, pq, send, logger);
  sessions.set(msg.session, s);
  opening = false;
  const auth = authFor("terminal", msg.session, msg.e2e, answer);
  send({ t: "terminal", session: msg.session, event: "ready", shell: SHELL_ID, e2e: answer, ...(auth ? { auth } : {}) });
}

export function handleBrowserMessage(msg: TerminalServerMsg) {
  const s = sessions.get(msg.session);
  if (!s) return;
  if (msg.action === "close") return s.end("closed by the viewer");
  if (msg.action === "e2e") { if (!browserPolicy().enabled || ownerPolicy().readOnly) return s.end("switched off while open"); return s.receive({ sid: msg.sid, seq: msg.seq, iv: msg.iv, ct: msg.ct }); }
  s.end("an unencrypted message arrived on an encrypted session");
}
export function closeAllBrowsers() { for (const s of [...sessions.values()]) s.end("the session was closed"); }
