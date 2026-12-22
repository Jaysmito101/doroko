import { spawn } from "node:child_process";
import { requireClientSdp } from "./account.ts";
import screenshot from "screenshot-desktop";
import type { Logger } from "./log.ts";
import { remoteDesktopPolicy } from "./policy.ts";
import { parseDesktopInput, validDesktopSdp, type DesktopDeviceMsg, type DesktopServerMsg } from "../shared/protocol.ts";
import { inputSupported, startInput, type InputSink } from "./desktopinput.ts";
import { showIndicator, type Indicator } from "./desktopoverlay.ts";
import type { Tier } from "../shared/desktopquality.ts";
import { VideoSender, encoderOrder, ffmpegBin, hasGpuScale, pipelineMemory, probe, startVideoEncoder, type Encoder, type VideoOutput } from "./video.ts";

const SESSION_LIMIT_MS = 15 * 60_000;
const MAX_DIMENSION = 7680;
const INPUT_PER_SECOND = 500; // pointer moves are throttled to a frame by the browser; this only stops a flood

type Monitor = { id: string; name: string; primary: boolean; width?: number; height?: number };
type CaptureTarget = { index: number; width: number; height: number; left: number; top: number; offsetX: number; offsetY: number };
type DesktopRun = {
  session: string;
  logger: Logger;
  send: (message: DesktopDeviceMsg) => void;
  video: VideoSender;
  timeout: ReturnType<typeof setTimeout>;
  policyTimer: ReturnType<typeof setInterval>;
  input?: InputSink;
  indicator?: Indicator;
  stopped: boolean;
};

let current: DesktopRun | null = null;
const opening = new Set<string>();
const cancelled = new Set<string>();

/**
 * The displays, cached for a short while: listing them is slow on Windows (screenshot-desktop compiles and runs a helper each time), and
 * the dashboard has just listed them when the person presses Connect.
 */
type Discovered = Awaited<ReturnType<typeof discoverNow>>;
let displayCache: { at: number; list: Discovered } | null = null;
let displayListing: Promise<Discovered> | null = null;
async function discover(maxAgeMs = 0): Promise<Discovered> {
  if (displayCache && Date.now() - displayCache.at <= maxAgeMs) return displayCache.list;
  return displayListing ??= discoverNow().then((list) => { displayCache = { at: Date.now(), list }; return list; }).finally(() => { displayListing = null; });
}
const DISPLAY_CACHE_MS = 60_000;

async function discoverNow() {
  const displays = await screenshot.listDisplays();
  return displays.slice(0, 32).map((display, index) => {
    const details = display as typeof display & {
      primary?: boolean; width?: number; height?: number; left?: number; top?: number; offsetX?: number; offsetY?: number;
    };
    const id = String(display.id).replace(/[\x00-\x1f\x7f]/g, "").slice(0, 128);
    const number = (value: unknown) => Number.isFinite(Number(value)) ? Number(value) : 0;
    return {
      id,
      name: String(display.name || `Display ${index + 1}`).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100),
      primary: details.primary === true,
      width: number(details.width) || undefined,
      height: number(details.height) || undefined,
      target: {
        index: Number.isSafeInteger(Number(display.id)) ? Number(display.id) : index,
        width: number(details.width),
        height: number(details.height),
        left: number(details.left),
        top: number(details.top),
        offsetX: number(details.offsetX ?? details.left),
        offsetY: number(details.offsetY ?? details.top),
      } satisfies CaptureTarget,
    };
  });
}

export async function listMonitors(): Promise<Monitor[]> {
  if (!remoteDesktopPolicy().enabled) throw new Error("Remote desktop is disabled on this device. Enable it locally with `doroko desktop on`.");
  const discovered = await discover();
  if (!current) void warm(discovered).catch(() => {}); // the person is about to press Connect: find out how to capture now, not then
  return discovered.map(({ target: _target, ...monitor }) => monitor);
}

/** Work out the capture pipeline for every display ahead of time (it is remembered, so this is quick after the first time). */
let warming: Promise<void> | null = null;
function warm(displays: Discovered) {
  return warming ??= (async () => {
    await Promise.all([encoderOrder(), process.platform === "win32" ? hasGpuScale() : Promise.resolve(false)]);
    if (process.platform === "win32") for (const d of displays) await ddagrabIndexFor(d.target, layoutOf(displays));
  })().finally(() => { warming = null; });
}

function sendError(send: DesktopRun["send"] | ((message: DesktopDeviceMsg) => void), session: string, message: string) {
  send({ t: "desktop", session, event: "error", message: message.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 500) });
}

function stop(run: DesktopRun) {
  if (run.stopped) return;
  run.stopped = true;
  clearTimeout(run.timeout);
  clearInterval(run.policyTimer);
  if (current === run) current = null;
  run.video.stop();
  run.input?.close();
  run.indicator?.stop();
}

function fail(run: DesktopRun, message: string) {
  if (run.stopped) return;
  sendError(run.send, run.session, message);
  run.video.reportError(message); // once the answer has gone, this is the way the viewer learns why
  run.logger.warn(`remote desktop session ${run.session} ended: ${message.slice(0, 180)}`);
  stop(run);
}

// ---------------- capture pipelines ----------------
// A pipeline is where frames come from (capture) and what turns them into H.264 (encoder). The best one this machine can run is
// tried first and the next one takes over if it fails to start, so a missing or unsupported GPU never means "no remote desktop".
// The GPU variant ("ddagrab-gpu") scales on the GPU and hands frames straight to the hardware encoder: no copy to system memory and back.
type Capture = "ddagrab" | "ddagrab-gpu" | "gdigrab" | "avfoundation" | "x11grab";
type Pipeline = { capture: Capture; encoder: Encoder; outputIdx?: number };
const pipeKey = (p: Pipeline) => `${p.capture}/${p.encoder}`;
const KIND = "desktop";

/** The display arrangement: what the remembered Desktop Duplication numbering belongs to. */
const layoutOf = (displays: Discovered) => displays.map((d) => `${d.target.left},${d.target.top},${d.target.width}x${d.target.height}`).sort().join(";");
const DDA_TRUST_MS = 24 * 3600_000;
type DdaSaved = { layout: string; at: number; sizes: ({ width: number; height: number } | null)[]; index: Record<string, number | null> };
/** "No Desktop Duplication output answered" is remembered too, but for less long (a screen that was off or locked can work later). */
const DDA_NONE_TRUST_MS = 2 * 3600_000;
/** How long a connect waits for Desktop Duplication probing it has no answer for yet; after that it uses GDI capture this time (the probe
 *  carries on in the background and the next connect has the answer). Probing a display that never answers takes 8 s. */
const DDA_WAIT_MS = 1_500;
const ddaSaved = (layout: string) => {
  const s = pipelineMemory.get<DdaSaved>("dda");
  if (!s || s.layout !== layout || !Array.isArray(s.sizes)) return null;
  return Date.now() - s.at < (s.sizes.length ? DDA_TRUST_MS : DDA_NONE_TRUST_MS) ? s : null;
};

let ddaSizes: { at: number; layout: string; sizes: ({ width: number; height: number } | null)[] } | null = null;
let ddaProbing: Promise<({ width: number; height: number } | null)[]> | null = null;
/** The size of each Desktop Duplication output (Windows), found by grabbing one frame from each (in parallel): ddagrab numbers outputs its own way. */
async function ddagrabOutputs(layout: string) {
  if (ddaSizes && ddaSizes.layout === layout && Date.now() - ddaSizes.at < 5 * 60_000) return ddaSizes.sizes;
  const kept = ddaSaved(layout);
  if (kept) { ddaSizes = { at: Date.now(), layout, sizes: kept.sizes }; return kept.sizes; }
  return ddaProbing ??= (async () => {
    const found = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const text = await probe(["-f", "lavfi", "-i", `ddagrab=output_idx=${i}:framerate=5,hwdownload,format=bgra`, "-frames:v", "1", "-f", "null", "-"], 8000);
      const m = /Video:[^\n]*?(\d{3,5})x(\d{3,5})/.exec(text);
      return m && !/Error opening input/i.test(text) ? { width: Number(m[1]), height: Number(m[2]) } : null;
    }));
    const end = found.findIndex((x) => x === null); // outputs are numbered from 0 without gaps
    const sizes = end < 0 ? found : found.slice(0, end);
    ddaSizes = { at: Date.now(), layout, sizes };
    pipelineMemory.set("dda", { layout, at: Date.now(), sizes, index: {} } satisfies DdaSaved); // none found is an answer too: do not probe again on every connect
    return sizes;
  })().finally(() => { ddaProbing = null; });
}

/** One tiny grayscale frame (32x18) from an ffmpeg input, to compare what two grabbers see. */
function tinyFrame(input: string[], ms = 8000): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    try {
      const c = spawn(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-nostdin", ...input, "-frames:v", "1", "-vf", "scale=32:18:flags=area,format=gray", "-f", "rawvideo", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      const t = setTimeout(() => { try { c.kill(); } catch {} }, ms);
      c.stdout?.on("data", (d: Buffer) => chunks.push(d));
      c.on("error", () => { clearTimeout(t); resolve(null); });
      c.on("close", () => { clearTimeout(t); const b = Buffer.concat(chunks); resolve(b.length === 576 ? b : null); });
    } catch { resolve(null); }
  });
}

/**
 * Which ddagrab output shows this monitor? ddagrab numbers outputs its own way, and a wrong guess would show the wrong screen.
 * A size seen once is certain. Several outputs of the same size are told apart by looking: the output whose picture matches what the
 * (always correct) GDI grabber sees of this monitor. If that is not clear, there is no answer and GDI is used.
 */
const ddaIndex = new Map<string, { at: number; idx: number | null }>();
async function ddagrabIndexFor(target: CaptureTarget, layout: string): Promise<number | null> {
  const key = `${target.left},${target.top},${target.width}x${target.height}`;
  const known = ddaIndex.get(key);
  if (known && Date.now() - known.at < 5 * 60_000) return known.idx;
  const kept = ddaSaved(layout);
  if (kept && key in kept.index) { ddaIndex.set(key, { at: Date.now(), idx: kept.index[key]! }); return kept.index[key]!; }
  const idx = await findDdagrabIndex(target, layout);
  ddaIndex.set(key, { at: Date.now(), idx });
  const now = ddaSaved(layout);
  if (now) pipelineMemory.set("dda", { ...now, index: { ...now.index, [key]: idx } } satisfies DdaSaved);
  return idx;
}
async function findDdagrabIndex(target: CaptureTarget, layout: string): Promise<number | null> {
  const sizes = await ddagrabOutputs(layout);
  const same = sizes.flatMap((x, i) => (x && x.width === target.width && x.height === target.height ? [i] : []));
  if (same.length <= 1) return same[0] ?? null;
  // all grabs at the same moment (a live screen changes between grabs taken a second apart), and a clear winner is required
  const [ref, ...frames] = await Promise.all([
    tinyFrame(["-f", "gdigrab", "-framerate", "5", "-offset_x", String(target.left), "-offset_y", String(target.top), "-video_size", `${target.width}x${target.height}`, "-draw_mouse", "0", "-i", "desktop"]),
    ...same.map((i) => tinyFrame(["-f", "lavfi", "-i", `ddagrab=output_idx=${i}:framerate=5:draw_mouse=0,hwdownload,format=bgra`])),
  ]);
  if (!ref) return null;
  const scored = same.flatMap((i, k) => {
    const f = frames[k];
    if (!f) return [];
    let sum = 0; for (let n = 0; n < 576; n++) sum += Math.abs(f[n]! - ref[n]!);
    return [{ i, d: sum / 576 }];
  }).sort((x, y) => x.d - y.d);
  const [best, next] = scored;
  if (!best || best.d >= 20) return null;
  return !next || next.d - best.d >= Math.max(1, next.d * 0.25) ? best.i : null;
}

async function pipelines(target: CaptureTarget, layout: string): Promise<Pipeline[]> {
  const encoders = await encoderOrder();
  const out: Pipeline[] = [];
  if (process.platform === "win32") {
    const [idx, gpu] = await Promise.all([
      Promise.race([ddagrabIndexFor(target, layout), new Promise<null>((resolve) => setTimeout(() => resolve(null), DDA_WAIT_MS))]),
      hasGpuScale(),
    ]);
    if (idx !== null) {
      // NVENC and AMF take the GPU frames directly (QSV would need a different device setup, so it keeps the copy)
      if (gpu) for (const encoder of encoders) if (encoder === "nvenc" || encoder === "amf") out.push({ capture: "ddagrab-gpu", encoder, outputIdx: idx });
      for (const encoder of encoders) out.push({ capture: "ddagrab", encoder, outputIdx: idx });
    }
    // GDI capture works everywhere; its frames are in system memory, which every encoder takes, so a GPU encoder still does the hard part
    for (const encoder of encoders) out.push({ capture: "gdigrab", encoder });
  } else {
    const capture: Capture = process.platform === "darwin" ? "avfoundation" : "x11grab";
    for (const encoder of encoders) out.push({ capture, encoder });
  }
  const live = out.filter((p) => !pipelineMemory.isBad(pipeKey(p)));
  // the one that worked last time goes first, but only ahead of ones that have failed before: a better pipeline nobody has tried yet
  // (new in this version, or it had no answer in time) still gets its chance
  const first = live.findIndex((p) => pipeKey(p) === pipelineMemory.lastGood(KIND));
  if (first > 0 && live.slice(0, first).every((p) => pipelineMemory.failedBefore(pipeKey(p)))) live.unshift(...live.splice(first, 1));
  return live.length ? live : [out[out.length - 1]!];
}

/** The size the GPU scaler produces: at most the preset's width, the display's shape, both even (the encoder needs that). */
export function scaledSize(width: number, height: number, maxWidth: number) {
  const w = Math.max(2, Math.floor(Math.min(maxWidth, width) / 2) * 2);
  return { w, h: Math.max(2, Math.round((height * w) / width / 2) * 2) };
}

function captureInputArgs(target: CaptureTarget, tier: Tier, pipe: Pipeline): string[] {
  if (pipe.capture === "avfoundation") {
    if (!Number.isSafeInteger(target.index) || target.index < 0) throw new Error("The selected display index is invalid. Refresh the monitor list and try again.");
    // screenshot-desktop's macOS display discovery provides IDs and names but no dimensions.
    // AVFoundation chooses the native display resolution, so don't reject those displays as 0×0.
    return ["-f", "avfoundation", "-framerate", String(tier.fps), "-capture_cursor", "1", "-i", `Capture screen ${target.index}:none`];
  }

  const { width, height } = target;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || height < 200 || width > MAX_DIMENSION || height > MAX_DIMENSION)
    throw new Error("The selected display has invalid or unsupported dimensions. Refresh the monitor list and try again.");

  if (pipe.capture === "ddagrab-gpu") {
    const { w, h } = scaledSize(width, height, tier.maxWidth);
    return ["-f", "lavfi", "-i", `ddagrab=output_idx=${pipe.outputIdx ?? 0}:framerate=${tier.fps}:draw_mouse=1,scale_d3d11=width=${w}:height=${h}:format=nv12`];
  }
  if (pipe.capture === "ddagrab") // Desktop Duplication: the GPU hands over each frame (GDI grabbing manages only about half the frame rate)
    return ["-f", "lavfi", "-i", `ddagrab=output_idx=${pipe.outputIdx ?? 0}:framerate=${tier.fps}:draw_mouse=1,hwdownload,format=bgra`];
  if (pipe.capture === "gdigrab")
    return ["-f", "gdigrab", "-framerate", String(tier.fps), "-draw_mouse", "1", "-offset_x", String(target.left), "-offset_y", String(target.top), "-video_size", `${width}x${height}`, "-i", "desktop"];
  const display = process.env.DISPLAY;
  if (!display) throw new Error("Live desktop capture needs an active X11 display. Start the daemon in the logged-in graphical session.");
  return ["-f", "x11grab", "-framerate", String(tier.fps), "-draw_mouse", "1", "-video_size", width + "x" + height, "-i", display + "+" + target.offsetX + "," + target.offsetY];
}

/** Try each compatible desktop capture/encoder pair until FFmpeg produces video. */
async function startCapture(target: CaptureTarget, layout: string, tier: Tier, output: VideoOutput, logger: Logger) {
  let lastError: Error = new Error("No video pipeline could start.");
  for (const pipe of await pipelines(target, layout)) {
    output.signal.throwIfAborted();
    try {
      const input = captureInputArgs(target, tier, pipe);
      const t0 = Date.now();
      const capture = await startVideoEncoder({ input, prescaled: pipe.capture === "ddagrab-gpu" }, tier, pipe.encoder, output);
      pipelineMemory.good(KIND, pipeKey(pipe));
      logger.info(`remote desktop video pipeline: ${pipeKey(pipe)}${pipe.outputIdx !== undefined ? ` (output ${pipe.outputIdx})` : ""}, first frame in ${Date.now() - t0} ms`);
      return capture;
    } catch (error) {
      output.signal.throwIfAborted();
      lastError = error as Error;
      logger.info(`remote desktop pipeline ${pipeKey(pipe)} did not start (${lastError.message.replace(/\s+/g, " ").slice(0, 160)}); trying the next`);
      if (/FFmpeg was not found|Could not start FFmpeg|invalid or unsupported dimensions|display index is invalid|X11 display/.test(lastError.message)) throw lastError;
      if (pipe.encoder !== "x264" || pipe.capture.startsWith("ddagrab")) pipelineMemory.bad(pipeKey(pipe)); // the last resort is never skipped
    }
  }
  throw lastError;
}

async function open(message: Extract<DesktopServerMsg, { action: "open" }>, logger: Logger, send: DesktopRun["send"], viaChannel = false) {
  if (!remoteDesktopPolicy().enabled) return sendError(send, message.session, "Remote desktop is disabled on this device. Enable it locally with `doroko desktop on`.");
  if (current || opening.size) return sendError(send, message.session, "This device already has an active remote desktop session.");
  if (!validDesktopSdp(message.sdp)) return sendError(send, message.session, "The browser offer is invalid or does not request a secure H.264 video track.");
  if (!viaChannel) { try { requireClientSdp(message.client, "desktop", message.sdp); } catch (e) { return sendError(send, message.session, (e as Error).message); } }
  opening.add(message.session);
  try {
    let displays = await discover(DISPLAY_CACHE_MS); // the list the dashboard just showed, unless it is old
    let found = displays.find((item) => item.id === message.monitor);
    if (!found && displayCache) { displays = await discover(); found = displays.find((item) => item.id === message.monitor); } // plugged in since
    if (cancelled.has(message.session)) return;
    if (!found) return sendError(send, message.session, "That monitor is no longer available. Refresh the monitor list and try again.");
    const display = found;
    const target = display.target, layout = layoutOf(displays);

    const video = new VideoSender(
      (tier, output) => startCapture(target, layout, tier, output, logger),
      (reason, starting) => fail(run, starting ? `Could not start live desktop video: ${reason}` : `Live screen capture stopped: ${reason}`),
      () => pipelines(target, layout), // probing overlaps the network setup
    );
    const { pc } = video;
    const run: DesktopRun = {
      session: message.session,
      logger,
      send,
      video,
      timeout: setTimeout(() => fail(run, "Remote desktop stopped after 15 minutes. Start a new session to continue."), SESSION_LIMIT_MS),
      policyTimer: setInterval(() => {
        if (!remoteDesktopPolicy().enabled) fail(run, "Remote desktop was disabled locally.");
      }, 1000),
      stopped: false,
    };
    current = run;

    // Mouse/keyboard control: only over this session's encrypted data channel, only while the owner's local policy allows it.
    const control = remoteDesktopPolicy().control && inputSupported();
    pc.onDataChannel.subscribe((channel) => {
      if (video.attachControl(channel)) return;
      if (channel.label !== "input" || !control || run.input || run.stopped) { try { channel.close(); } catch {} return; }
      run.input = startInput(display.target, logger);
      logger.info(`remote desktop control channel opened (${display.name})`);
      let windowStart = Date.now(), count = 0, warned = false;
      channel.onMessage.subscribe((data) => {
        if (run.stopped || !run.input) return;
        const now = Date.now();
        if (now - windowStart >= 1000) { windowStart = now; count = 0; }
        if (++count > INPUT_PER_SECOND) return;
        if (!remoteDesktopPolicy().control) {
          run.input.send({ t: "release" });
          if (!warned) { warned = true; logger.warn("remote desktop input ignored: control was turned off locally"); }
          return;
        }
        const input = parseDesktopInput(typeof data === "string" ? data : null);
        if (input) run.input.send(input);
      });
    });

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") fail(run, "A direct WebRTC video connection could not be established. Check that both networks allow peer-to-peer traffic.");
      else if (pc.connectionState === "closed" && !run.stopped) stop(run);
    };

    const sdp = await video.answer(message.sdp);
    if (current !== run || run.stopped) return;
    if (!remoteDesktopPolicy().enabled) throw new Error("Remote desktop was disabled locally.");
    if (current === run && !run.stopped) {
      logger.info(`remote desktop answered (${display.name}${control ? ", control allowed" : ", view only"}); video starts when the connection opens`);
      // always visible on the shared screen while anyone is watching; not something the dashboard can switch off
      run.indicator = showIndicator({ left: display.target.left, top: display.target.top, width: display.target.width || 1280, height: display.target.height || 720 }, logger);
      send({ t: "desktop", session: run.session, event: "answer", sdp, control });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (current?.session === message.session) fail(current, `Could not start live desktop video: ${reason}`);
    else if (!cancelled.has(message.session)) sendError(send, message.session, `Could not establish the direct video connection: ${reason}`);
  } finally {
    opening.delete(message.session);
    cancelled.delete(message.session);
  }
}

export function handleMessage(logger: Logger, message: DesktopServerMsg, send: DesktopRun["send"]) {
  if (message.action === "close") {
    if (current?.session === message.session) stop(current);
    else if (opening.has(message.session)) cancelled.add(message.session);
    return;
  }
  void open(message, logger, send).catch((error) => {
    const reason = error instanceof Error ? error.message : String(error);
    sendError(send, message.session, `Could not establish the direct video connection: ${reason}`);
    opening.delete(message.session);
    cancelled.delete(message.session);
  });
}

/**
 * The dashboard's way to start remote desktop: over its direct channel to this device (daemon/rtcrpc.ts), which the device signed and the
 * browser's account credential opened, so the WebRTC offer and answer (and the DTLS fingerprints in them) cannot be swapped by the server.
 * Resolves with the answer; a failure after that ends the video connection, which the browser sees.
 */
export function start(logger: Logger, session: string, monitor: string, sdp: string): Promise<{ sdp: string; control: boolean }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const send = (m: DesktopDeviceMsg) => {
      if (settled) return;
      if (m.t === "desktop" && m.event === "answer") { settled = true; resolve({ sdp: m.sdp, control: m.control }); }
      else if (m.t === "desktop" && m.event === "error") { settled = true; reject(new Error(m.message)); }
    };
    open({ t: "desktop", session, action: "open", monitor, sdp }, logger, send as DesktopRun["send"], true).catch((e) => {
      opening.delete(session); cancelled.delete(session);
      if (!settled) { settled = true; reject(e instanceof Error ? e : new Error(String(e))); }
    });
  });
}
export function stopSession(session: string) {
  if (current?.session === session) stop(current);
  else if (opening.has(session)) cancelled.add(session);
  return { ok: true };
}

export function closeAll() {
  for (const session of opening) cancelled.add(session);
  if (current) stop(current);
}
