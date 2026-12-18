import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import screenshot from "screenshot-desktop";
import { MediaStreamTrack, RTCPeerConnection, useH264, type RTCDataChannel } from "werift";
import type { Logger } from "./log.ts";
import { remoteDesktopPolicy } from "./policy.ts";
import { parseDesktopInput, validDesktopSdp, type DesktopDeviceMsg, type DesktopServerMsg } from "../shared/protocol.ts";
import { inputSupported, startInput, type InputSink } from "./desktopinput.ts";
import { showIndicator, type Indicator } from "./desktopoverlay.ts";
import { QualityController, TIERS, parseCtl, type Tier } from "../shared/desktopquality.ts";

const STUN = "stun:stun.cloudflare.com:3478";
const SESSION_LIMIT_MS = 15 * 60_000;
const CAPTURE_START_MS = 10_000;
const MAX_DIMENSION = 7680;
const START_TIER = 1; // "Good": sharp, and light enough to start on most links; auto mode moves from here
const ICE_GATHER_MS = 15_000;
const INPUT_PER_SECOND = 500; // pointer moves are throttled to a frame by the browser; this only stops a flood
// werift only enables VP8 by default; without an explicit H.264 entry it rejects the browser's
// H.264-only offer (port 0, inactive). Advertise exactly what FFmpeg emits: constrained baseline, mode 1.
export const VIDEO_CODECS = { audio: [], video: [useH264({ parameters: "profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1" })] };

type Monitor = { id: string; name: string; primary: boolean; width?: number; height?: number };
type CaptureTarget = { index: number; width: number; height: number; left: number; top: number; offsetX: number; offsetY: number };
type VideoCapture = { stop: () => void };
type DesktopRun = {
  session: string;
  target: CaptureTarget;
  logger: Logger;
  send: (message: DesktopDeviceMsg) => void;
  pc: RTCPeerConnection;
  track: MediaStreamTrack;
  timeout: ReturnType<typeof setTimeout>;
  policyTimer: ReturnType<typeof setInterval>;
  capture?: StartedCapture;
  input?: InputSink;
  indicator?: Indicator;
  quality: QualityController;
  ctl?: RTCDataChannel;
  switching: boolean;
  /** The preset the running capture was started with, and the one asked for while a change is under way. */
  activeTier: number;
  wantTier: number;
  lastStats: number;
  stopped: boolean;
};

let current: DesktopRun | null = null;
const opening = new Set<string>();
const cancelled = new Set<string>();

async function discover() {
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
  return discovered.map(({ target: _target, ...monitor }) => monitor);
}

function sendError(send: DesktopRun["send"] | ((message: DesktopDeviceMsg) => void), session: string, message: string) {
  send({ t: "desktop", session, event: "error", message: message.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 500) });
}

/** Gathering can take seconds (every interface, STUN retries); stop shortly after a public (srflx) candidate arrives. */
function waitForIceGathering(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    let early: ReturnType<typeof setTimeout> | undefined;
    const finish = () => { clearTimeout(timer); clearTimeout(early); state.unSubscribe(); candidate.unSubscribe(); resolve(); };
    const timer = setTimeout(finish, ICE_GATHER_MS);
    const state = pc.iceGatheringStateChange.subscribe((value) => { if (value === "complete") finish(); });
    // candidates that arrived before we started listening are in the description already: do not wait for ones that will never come again
    const have = pc.localDescription?.sdp ?? "";
    if (/ typ srflx /.test(have)) early = setTimeout(finish, 250);
    else if (/^a=candidate:/m.test(have)) early = setTimeout(finish, 2500);
    const candidate = pc.onIceCandidate.subscribe((value) => {
      if (!value?.candidate) return;
      if (/ typ srflx /.test(value.candidate)) { clearTimeout(early); early = setTimeout(finish, 250); }
      else early ??= setTimeout(finish, 2500);
    });
  });
}

function stop(run: DesktopRun) {
  if (run.stopped) return;
  run.stopped = true;
  clearTimeout(run.timeout);
  clearInterval(run.policyTimer);
  if (current === run) current = null;
  run.capture?.stop();
  run.input?.close();
  run.indicator?.stop();
  run.track.stop();
  void run.pc.close().catch(() => {});
}

function fail(run: DesktopRun, message: string) {
  if (run.stopped) return;
  sendError(run.send, run.session, message);
  run.logger.warn(`remote desktop session ${run.session} ended: ${message.slice(0, 180)}`);
  stop(run);
}

// ---------------- capture pipelines ----------------
// A pipeline is where frames come from (capture) and what turns them into H.264 (encoder). The best one this machine can run is
// tried first and the next one takes over if it fails to start, so a missing or unsupported GPU never means "no remote desktop".
type Capture = "ddagrab" | "gdigrab" | "avfoundation" | "x11grab";
type Encoder = "nvenc" | "amf" | "qsv" | "videotoolbox" | "x264";
type Pipeline = { capture: Capture; encoder: Encoder; outputIdx?: number };
const pipeKey = (p: Pipeline) => `${p.capture}/${p.encoder}`;
const badPipelines = new Set<string>();      // failed to start on this machine: not tried again until the daemon restarts
let lastGood: string | null = null;           // tried first next time

const ffmpegBin = () => process.env.DOROKO_FFMPEG_PATH || "ffmpeg";

/** Run ffmpeg to completion for a short probe; resolves with its output (never rejects). */
function probe(args: string[], ms = 6000): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    try {
      const c = spawn(ffmpegBin(), ["-hide_banner", "-nostdin", ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const t = setTimeout(() => { try { c.kill(); } catch {} }, ms);
      const take = (d: Buffer) => { out = (out + d.toString("utf8")).slice(-40_000); }; // lists go to stdout, diagnostics to stderr
      c.stdout?.on("data", take); c.stderr?.on("data", take);
      c.on("error", () => { clearTimeout(t); resolve(out); });
      c.on("close", () => { clearTimeout(t); resolve(out); });
    } catch { resolve(out); }
  });
}

let encoderList: Promise<Set<Encoder>> | null = null;
/** The H.264 encoders this FFmpeg build has (a hardware one only helps if the machine has the hardware, which the first start finds out). */
function availableEncoders(): Promise<Set<Encoder>> {
  return encoderList ??= probe(["-encoders"]).then((text) => {
    const have = new Set<Encoder>(["x264"]);
    if (/\bh264_nvenc\b/.test(text)) have.add("nvenc");
    if (/\bh264_amf\b/.test(text)) have.add("amf");
    if (/\bh264_qsv\b/.test(text)) have.add("qsv");
    if (/\bh264_videotoolbox\b/.test(text)) have.add("videotoolbox");
    return have;
  });
}

let ddaSizes: { at: number; sizes: ({ width: number; height: number } | null)[] } | null = null;
/** The size of each Desktop Duplication output (Windows), found by grabbing one frame from each (in parallel): ddagrab numbers outputs its own way. */
async function ddagrabOutputs() {
  if (ddaSizes && Date.now() - ddaSizes.at < 5 * 60_000) return ddaSizes.sizes;
  const found = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const text = await probe(["-f", "lavfi", "-i", `ddagrab=output_idx=${i}:framerate=5,hwdownload,format=bgra`, "-frames:v", "1", "-f", "null", "-"], 8000);
    const m = /Video:[^\n]*?(\d{3,5})x(\d{3,5})/.exec(text);
    return m && !/Error opening input/i.test(text) ? { width: Number(m[1]), height: Number(m[2]) } : null;
  }));
  const end = found.findIndex((x) => x === null); // outputs are numbered from 0 without gaps
  const sizes = end < 0 ? found : found.slice(0, end);
  ddaSizes = { at: Date.now(), sizes };
  return sizes;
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
async function ddagrabIndexFor(target: CaptureTarget): Promise<number | null> {
  const key = `${target.left},${target.top},${target.width}x${target.height}`;
  const known = ddaIndex.get(key);
  if (known && Date.now() - known.at < 5 * 60_000) return known.idx;
  const idx = await findDdagrabIndex(target);
  ddaIndex.set(key, { at: Date.now(), idx });
  return idx;
}
async function findDdagrabIndex(target: CaptureTarget): Promise<number | null> {
  const sizes = await ddagrabOutputs();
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

async function pipelines(target: CaptureTarget): Promise<Pipeline[]> {
  const forced = (process.env.DOROKO_DESKTOP_ENCODER || "").toLowerCase();
  const have = await availableEncoders();
  const hw: Encoder[] = process.platform === "win32" ? ["nvenc", "amf", "qsv"] : process.platform === "darwin" ? ["videotoolbox"] : [];
  const encoders: Encoder[] = forced === "x264" ? ["x264"] : [...hw.filter((e) => have.has(e)), "x264"];
  const out: Pipeline[] = [];
  if (process.platform === "win32") {
    const idx = await ddagrabIndexFor(target);
    if (idx !== null) for (const encoder of encoders) out.push({ capture: "ddagrab", encoder, outputIdx: idx });
    out.push({ capture: "gdigrab", encoder: "x264" });
  } else {
    const capture: Capture = process.platform === "darwin" ? "avfoundation" : "x11grab";
    for (const encoder of encoders) out.push({ capture, encoder });
  }
  const live = out.filter((p) => !badPipelines.has(pipeKey(p)));
  const first = live.findIndex((p) => pipeKey(p) === lastGood);
  if (first > 0) live.unshift(...live.splice(first, 1));
  return live.length ? live : [out[out.length - 1]!];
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

  if (pipe.capture === "ddagrab") // Desktop Duplication: the GPU hands over each frame (GDI grabbing manages only about half the frame rate)
    return ["-f", "lavfi", "-i", `ddagrab=output_idx=${pipe.outputIdx ?? 0}:framerate=${tier.fps}:draw_mouse=1,hwdownload,format=bgra`];
  if (pipe.capture === "gdigrab")
    return ["-f", "gdigrab", "-framerate", String(tier.fps), "-draw_mouse", "1", "-offset_x", String(target.left), "-offset_y", String(target.top), "-video_size", `${width}x${height}`, "-i", "desktop"];
  const display = process.env.DISPLAY;
  if (!display) throw new Error("Live desktop capture needs an active X11 display. Start the daemon in the logged-in graphical session.");
  return ["-f", "x11grab", "-framerate", String(tier.fps), "-draw_mouse", "1", "-video_size", width + "x" + height, "-i", display + "+" + target.offsetX + "," + target.offsetY];
}

function encoderArgs(enc: Encoder, tier: Tier): string[] {
  const rate = ["-b:v", `${tier.kbps}k`, "-maxrate", `${tier.kbps}k`, "-bufsize", `${Math.max(150, Math.round(tier.kbps * 0.3))}k`];
  const gop = ["-g", String(tier.fps * 2), "-keyint_min", String(tier.fps * 2)];
  // hardware encoders put SPS/PPS only in the stream header: repeat them at every key frame so a viewer can join or recover at any one
  const headers = ["-bsf:v", "dump_extra=freq=keyframe"];
  switch (enc) {
    case "nvenc": return ["-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ll", "-rc", "cbr", "-profile:v", "baseline", "-bf", "0", "-forced-idr", "1", ...rate, ...gop, ...headers];
    case "amf": return ["-c:v", "h264_amf", "-usage", "ultralowlatency", "-quality", "speed", "-rc", "cbr", "-profile:v", "constrained_baseline", ...rate, ...gop, ...headers];
    case "qsv": return ["-c:v", "h264_qsv", "-preset", "veryfast", "-look_ahead", "0", "-profile:v", "baseline", "-bf", "0", ...rate, ...gop, ...headers];
    case "videotoolbox": return ["-c:v", "h264_videotoolbox", "-realtime", "1", "-profile:v", "baseline", ...rate, ...gop, ...headers];
    default: return ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-level:v", "4.1",
      "-x264-params", "repeat-headers=1:sliced-threads=1", "-sc_threshold", "0", ...rate, ...gop];
  }
}

function ffmpegArgs(target: CaptureTarget, port: number, tier: Tier, pipe: Pipeline): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-fflags", "+nobuffer", "-flags", "+low_delay",
    ...captureInputArgs(target, tier, pipe),
    // fast_bilinear: the default scaler (bicubic) cost more than the encoder on large screens
    "-an", "-vf", `scale=w='trunc(min(${tier.maxWidth},iw)/2)*2':h=-2:flags=fast_bilinear,format=yuv420p`,
    ...encoderArgs(pipe.encoder, tier),
    "-payload_type", "96", "-flush_packets", "1", "-f", "rtp", `rtp://127.0.0.1:${port}?pkt_size=1200`,
  ];
}

type StartedCapture = VideoCapture & { encoder: Encoder };

/** Start the best pipeline that works. `resume`: this replaces a running capture on the same track (a quality change), not a first start. */
async function startCapture(target: CaptureTarget, track: MediaStreamTrack, tier: Tier, onFailure: (message: string) => void, resume: boolean, logger: Logger): Promise<StartedCapture> {
  let lastError: Error = new Error("No video pipeline could start.");
  for (const pipe of await pipelines(target)) {
    try {
      const capture = await spawnCapture(target, track, tier, pipe, onFailure, resume);
      lastGood = pipeKey(pipe);
      logger.info(`remote desktop video pipeline: ${pipeKey(pipe)}${pipe.outputIdx !== undefined ? ` (output ${pipe.outputIdx})` : ""}`);
      return { ...capture, encoder: pipe.encoder };
    } catch (error) {
      lastError = error as Error;
      logger.info(`remote desktop pipeline ${pipeKey(pipe)} did not start (${lastError.message.replace(/\s+/g, " ").slice(0, 160)}); trying the next`);
      if (/FFmpeg was not found|Could not start FFmpeg|invalid or unsupported dimensions|display index is invalid|X11 display/.test(lastError.message)) throw lastError; // no other pipeline can fix that
      if (pipe.capture === "ddagrab" || pipe.encoder !== "x264") badPipelines.add(pipeKey(pipe)); // the fallback is always kept
    }
  }
  throw lastError;
}

async function spawnCapture(target: CaptureTarget, track: MediaStreamTrack, tier: Tier, pipe: Pipeline, onFailure: (message: string) => void, resume: boolean): Promise<VideoCapture> {
  const socket = createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => { socket.removeListener("listening", ready); reject(error); };
      const ready = () => { socket.removeListener("error", failed); resolve(); };
      socket.once("error", failed);
      socket.once("listening", ready);
      socket.bind(0, "127.0.0.1");
    });
  } catch (error) {
    try { socket.close(); } catch {}
    throw error;
  }

  const port = socket.address().port;
  let child;
  try {
    child = spawn(ffmpegBin(), ffmpegArgs(target, port, tier, pipe), {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    try { socket.close(); } catch {}
    throw error;
  }

  let stopped = false;
  let firstPacket = false;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let stderr = "";
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (startupTimer) clearTimeout(startupTimer);
    socket.removeAllListeners();
    try { socket.close(); } catch {}
    if (child.exitCode === null) { try { child.kill(); } catch {} }
  };
  const captureError = (message: string) => {
    if (stopped) return;
    const detail = stderr.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(-1200);
    const error = new Error(detail ? `${message}: ${detail}` : message);
    if (!firstPacket) rejectReady(error);
    else onFailure(error.message);
    cleanup();
  };

  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
  child.once("error", (error) => captureError((error as NodeJS.ErrnoException).code === "ENOENT"
    ? `FFmpeg was not found (${ffmpegBin()}). Install FFmpeg on the device, add it to the daemon PATH, or set DOROKO_FFMPEG_PATH`
    : `Could not start FFmpeg (${ffmpegBin()}): ${error.message}`));
  child.once("exit", (code, signal) => {
    if (!stopped) captureError(`FFmpeg stopped unexpectedly (exit ${code ?? signal ?? "unknown"})`);
  });
  socket.on("error", (error) => captureError(`The local video transport failed: ${error.message}`));
  socket.on("message", (packet) => {
    if (stopped) return;
    if (!firstPacket && resume) { try { (track as unknown as { notifySourceChanged?: (h: unknown) => void }).notifySourceChanged?.({}); } catch {} } // a new encoder continues the same stream
    try { track.writeRtp(packet); }
    catch (error) { captureError(`Could not send the encoded video track: ${error instanceof Error ? error.message : String(error)}`); return; }
    if (!firstPacket) {
      firstPacket = true;
      if (startupTimer) clearTimeout(startupTimer);
      resolveReady();
    }
  });
  // a hardware encoder on a machine without the hardware fails fast; a software one may need longer on a slow machine
  startupTimer = setTimeout(() => captureError("FFmpeg started but produced no live video in time"), pipe.encoder === "x264" ? CAPTURE_START_MS : 6_000);

  try {
    await ready;
  } catch (error) {
    cleanup();
    throw error;
  }
  return { stop: cleanup };
}

/** Tell the viewer which preset is running (it shows it, and whether it is chosen automatically). */
function replyQuality(run: DesktopRun) {
  try {
    if (run.ctl?.readyState === "open") run.ctl.send(JSON.stringify({ t: "quality", tier: run.quality.tier, auto: run.quality.manual === null, encoder: run.capture?.encoder ?? "x264" }));
  } catch {}
}

/** Re-encode at another preset: the capture is restarted on the same video track (a brief hitch, then the picture continues). */
async function applyTier(run: DesktopRun, index: number) {
  run.wantTier = index;
  if (run.stopped || run.switching || !run.capture) return;
  run.switching = true;
  try {
    while (!run.stopped && run.activeTier !== run.wantTier) {
      const want = run.wantTier, tier = TIERS[want]!;
      run.capture?.stop();
      run.capture = await startCapture(run.target, run.track, tier, (reason) => fail(run, `Live screen capture stopped: ${reason}`), true, run.logger);
      run.activeTier = want;
      if (run.stopped) { run.capture.stop(); break; }
      run.logger.info(`remote desktop quality ${tier.name} (${tier.maxWidth}px, ${tier.fps} fps, ${tier.kbps} kbps, ${run.capture.encoder})`);
      replyQuality(run);
    }
  } catch (error) {
    fail(run, `Could not change the video quality: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    run.switching = false;
  }
}

/** The viewer's control channel: it can pick a quality preset and report what it receives, and nothing else (no input of any kind). */
function attachCtl(run: DesktopRun, channel: RTCDataChannel) {
  run.ctl = channel;
  let windowStart = Date.now(), count = 0;
  channel.onMessage.subscribe((data) => {
    if (run.stopped) return;
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; count = 0; }
    if (++count > 20) return;
    const m = parseCtl(typeof data === "string" ? data : null);
    if (!m) return;
    let next: number | null = null;
    if (m.t === "quality") next = run.quality.set(m.level, now);
    else if (!run.switching && now - run.lastStats >= 1000) { run.lastStats = now; next = run.quality.feed(m, now); } // measurements taken mid-change describe the old picture
    if (next !== null && next !== run.activeTier) void applyTier(run, next);
    else if (m.t === "quality") replyQuality(run);
  });
  channel.onopen = () => replyQuality(run);
}

async function open(message: Extract<DesktopServerMsg, { action: "open" }>, logger: Logger, send: DesktopRun["send"]) {
  if (!remoteDesktopPolicy().enabled) return sendError(send, message.session, "Remote desktop is disabled on this device. Enable it locally with `doroko desktop on`.");
  if (current || opening.size) return sendError(send, message.session, "This device already has an active remote desktop session.");
  if (!validDesktopSdp(message.sdp)) return sendError(send, message.session, "The browser offer is invalid or does not request a secure H.264 video track.");
  opening.add(message.session);
  try {
    const displays = await discover();
    if (cancelled.has(message.session)) return;
    const display = displays.find((item) => item.id === message.monitor);
    if (!display) return sendError(send, message.session, "That monitor is no longer available. Refresh the monitor list and try again.");

    const pc = new RTCPeerConnection({ iceServers: [{ urls: STUN }], codecs: VIDEO_CODECS });
    const track = new MediaStreamTrack({ kind: "video" });
    const run: DesktopRun = {
      session: message.session,
      target: display.target,
      logger,
      send,
      pc,
      track,
      quality: new QualityController(START_TIER),
      switching: false, activeTier: START_TIER, wantTier: START_TIER, lastStats: 0,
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
      if (channel.label === "ctl" && !run.ctl && !run.stopped) { attachCtl(run, channel); return; }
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

    await pc.setRemoteDescription({ type: "offer", sdp: message.sdp });
    if (cancelled.has(message.session)) return stop(run);
    pc.addTrack(track);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    // The answer is signalled once (no trickle ICE), so it must carry the gathered candidates.
    // FFmpeg starts at the same time: both take a second or more, so the viewer waits for the slower one only.
    const capturing = startCapture(display.target, track, TIERS[START_TIER]!, (reason) => fail(run, `Live screen capture stopped: ${reason}`), false, logger);
    capturing.catch(() => {}); // awaited below; don't leave a rejection unhandled while ICE finishes
    await waitForIceGathering(pc);
    const capture = await capturing;
    if (cancelled.has(message.session)) { capture.stop(); return stop(run); }
    if (current !== run || run.stopped) return capture.stop();
    run.capture = capture;
    const sdp = pc.localDescription?.sdp;
    if (!validDesktopSdp(sdp)) throw new Error("The WebRTC video answer was incomplete or did not negotiate H.264.");
    if (!remoteDesktopPolicy().enabled) throw new Error("Remote desktop was disabled locally.");
    if (current === run && !run.stopped) {
      logger.info(`remote desktop video connected (${display.name}, ${TIERS[START_TIER]!.fps} fps target, H.264 via ${capture.encoder}${control ? ", control allowed" : ", view only"})`);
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

export function closeAll() {
  for (const session of opening) cancelled.add(session);
  if (current) stop(current);
}
