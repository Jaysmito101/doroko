import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import screenshot from "screenshot-desktop";
import { MediaStreamTrack, RTCPeerConnection, useH264 } from "werift";
import type { Logger } from "./log.ts";
import { remoteDesktopPolicy } from "./policy.ts";
import { parseDesktopInput, validDesktopSdp, type DesktopDeviceMsg, type DesktopServerMsg } from "../shared/protocol.ts";
import { inputSupported, startInput, type InputSink } from "./desktopinput.ts";

const STUN = "stun:stun.cloudflare.com:3478";
const FPS = 30;
const SESSION_LIMIT_MS = 15 * 60_000;
const CAPTURE_START_MS = 10_000;
const MAX_DIMENSION = 7680;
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
  capture?: VideoCapture;
  input?: InputSink;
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
  run.track.stop();
  void run.pc.close().catch(() => {});
}

function fail(run: DesktopRun, message: string) {
  if (run.stopped) return;
  sendError(run.send, run.session, message);
  run.logger.warn(`remote desktop session ${run.session} ended: ${message.slice(0, 180)}`);
  stop(run);
}

function captureInputArgs(target: CaptureTarget): string[] {
  if (process.platform === "darwin") {
    if (!Number.isSafeInteger(target.index) || target.index < 0) throw new Error("The selected display index is invalid. Refresh the monitor list and try again.");
    // screenshot-desktop's macOS display discovery provides IDs and names but no dimensions.
    // AVFoundation chooses the native display resolution, so don't reject those displays as 0×0.
    return ["-f", "avfoundation", "-framerate", String(FPS), "-capture_cursor", "1", "-i", `Capture screen ${target.index}:none`];
  }

  const { width, height } = target;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || height < 200 || width > MAX_DIMENSION || height > MAX_DIMENSION)
    throw new Error("The selected display has invalid or unsupported dimensions. Refresh the monitor list and try again.");

  if (process.platform === "win32") {
    return ["-f", "gdigrab", "-framerate", String(FPS), "-draw_mouse", "1", "-offset_x", String(target.left), "-offset_y", String(target.top), "-video_size", `${width}x${height}`, "-i", "desktop"];
  }
  if (process.platform === "linux") {
    const display = process.env.DISPLAY;
    if (!display) throw new Error("Live desktop capture needs an active X11 display. Start the daemon in the logged-in graphical session.");
    return ["-f", "x11grab", "-framerate", String(FPS), "-draw_mouse", "1", "-video_size", width + "x" + height, "-i", display + "+" + target.offsetX + "," + target.offsetY];
  }
  throw new Error(`Live desktop capture is not supported on ${process.platform}.`);
}

function ffmpegArgs(target: CaptureTarget, port: number): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    ...captureInputArgs(target),
    "-an", "-vf", "scale=w='trunc(min(1920,iw)/2)*2':h='trunc(min(1920,ih)/2)*2':force_original_aspect_ratio=decrease:force_divisible_by=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
    "-profile:v", "baseline", "-level:v", "4.1", "-pix_fmt", "yuv420p",
    "-x264-params", "repeat-headers=1",
    "-g", String(FPS), "-keyint_min", String(FPS), "-sc_threshold", "0",
    "-b:v", "3500k", "-maxrate", "4500k", "-bufsize", "1200k", "-threads", "3",
    "-payload_type", "96", "-flush_packets", "1", "-f", "rtp", `rtp://127.0.0.1:${port}?pkt_size=1200`,
  ];
}

async function startCapture(target: CaptureTarget, track: MediaStreamTrack, onFailure: (message: string) => void): Promise<VideoCapture> {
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
    child = spawn(process.env.DOROKO_FFMPEG_PATH || "ffmpeg", ffmpegArgs(target, port), {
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
    ? `FFmpeg was not found (${process.env.DOROKO_FFMPEG_PATH || "ffmpeg"}). Install FFmpeg on the device, add it to the daemon PATH, or set DOROKO_FFMPEG_PATH`
    : `Could not start FFmpeg (${process.env.DOROKO_FFMPEG_PATH || "ffmpeg"}): ${error.message}`));
  child.once("exit", (code, signal) => {
    if (!stopped) captureError(`FFmpeg stopped unexpectedly (exit ${code ?? signal ?? "unknown"})`);
  });
  socket.on("error", (error) => captureError(`The local video transport failed: ${error.message}`));
  socket.on("message", (packet) => {
    if (stopped) return;
    try { track.writeRtp(packet); }
    catch (error) { captureError(`Could not send the encoded video track: ${error instanceof Error ? error.message : String(error)}`); return; }
    if (!firstPacket) {
      firstPacket = true;
      if (startupTimer) clearTimeout(startupTimer);
      resolveReady();
    }
  });
  startupTimer = setTimeout(() => captureError("FFmpeg started but produced no live video within 10 seconds"), CAPTURE_START_MS);

  try {
    await ready;
  } catch (error) {
    cleanup();
    throw error;
  }
  return { stop: cleanup };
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
    const capturing = startCapture(display.target, track, (reason) => fail(run, `Live screen capture stopped: ${reason}`));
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
      logger.info(`remote desktop video connected (${display.name}, ${FPS} fps target, H.264${control ? ", control allowed" : ", view only"})`);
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
