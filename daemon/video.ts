import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomicfile.ts";
import { configDir } from "./paths.ts";
import { MediaStreamTrack, RTCPeerConnection, useH264, type RTCDataChannel } from "werift";
import { QualityController, TIERS, parseCtl, type Tier } from "../shared/desktopquality.ts";
import { validDesktopSdp } from "../shared/protocol.ts";
import { VIDEO_STUN } from "../shared/video.ts";

const ICE_GATHER_MS = 15_000;
/** With no public (STUN) address yet, how long after the first local one to stop waiting: the STUN answer normally takes well under this. */
const HOST_ONLY_MS = 1_000;
const START_TIER = 1;
// Werift defaults to VP8. Match the dashboard's H.264 packetization mode.
export const VIDEO_CODECS = { audio: [], video: [useH264({ parameters: "profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1" })] };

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
    else if (/^a=candidate:/m.test(have)) early = setTimeout(finish, HOST_ONLY_MS);
    const candidate = pc.onIceCandidate.subscribe((value) => {
      if (!value?.candidate) return;
      if (/ typ srflx /.test(value.candidate)) { clearTimeout(early); early = setTimeout(finish, 250); }
      else early ??= setTimeout(finish, HOST_ONLY_MS);
    });
  });
}

export type Encoder = "nvenc" | "amf" | "qsv" | "videotoolbox" | "x264";
/**
 * The FFmpeg to run. A Scoop install puts a small launcher ("shim") on PATH that starts the real ffmpeg.exe as its own child: run the real
 * one directly, so stopping a capture stops FFmpeg itself (not only the launcher, which can leave FFmpeg holding the screen) and every
 * start skips the extra process.
 */
let resolvedFfmpeg: { from: string; to: string } | null = null;
export function ffmpegBin(): string {
  const configured = process.env.DOROKO_FFMPEG_PATH || "ffmpeg";
  if (process.platform !== "win32") return configured;
  if (resolvedFfmpeg?.from === configured) return resolvedFfmpeg.to;
  let to = configured;
  try {
    const exe = Bun.which(configured);
    if (exe && /\.exe$/i.test(exe)) {
      const shim = exe.replace(/\.exe$/i, ".shim");
      if (existsSync(shim)) {
        const target = /^\s*path\s*=\s*"?([^"\r\n]+?)"?\s*$/m.exec(readFileSync(shim, "utf8"))?.[1];
        if (target && /\.exe$/i.test(target) && existsSync(target)) to = target;
      }
    }
  } catch { /* use what PATH gives */ }
  resolvedFfmpeg = { from: configured, to };
  return to;
}

/**
 * Real-time settings: no frame may wait inside the encoder. Hardware encoders buffer frames by default for throughput (NVENC's `delay`
 * defaults to "as many as it likes", QSV's `async_depth` to 4), which costs several frames of latency, so both are pinned to zero / one.
 * A key frame every second: a viewer that lost a packet the retransmission could not save waits at most that long (the WebRTC receiver
 * only resumes at a key frame, and FFmpeg cannot be asked for one on demand).
 */
export function encoderArgs(enc: Encoder, tier: Tier): string[] {
  const rate = ["-b:v", `${tier.kbps}k`, "-maxrate", `${tier.kbps}k`, "-bufsize", `${Math.max(150, Math.round(tier.kbps * 0.3))}k`];
  const gop = ["-g", String(tier.fps), "-keyint_min", String(tier.fps)];
  // hardware encoders put SPS/PPS only in the stream header: repeat them at every key frame so a viewer can join or recover at any one
  const headers = ["-bsf:v", "dump_extra=freq=keyframe"];
  switch (enc) {
    case "nvenc": return ["-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ull", "-zerolatency", "1", "-delay", "0", "-rc", "cbr", "-profile:v", "baseline", "-bf", "0", "-forced-idr", "1", ...rate, ...gop, ...headers];
    case "amf": return ["-c:v", "h264_amf", "-usage", "ultralowlatency", "-quality", "speed", "-rc", "cbr", "-profile:v", "constrained_baseline", ...rate, ...gop, ...headers];
    case "qsv": return ["-c:v", "h264_qsv", "-preset", "veryfast", "-look_ahead", "0", "-async_depth", "1", "-profile:v", "baseline", "-bf", "0", ...rate, ...gop, ...headers];
    case "videotoolbox": return ["-c:v", "h264_videotoolbox", "-realtime", "1", "-profile:v", "baseline", ...rate, ...gop, ...headers];
    default: return ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-level:v", "4.1",
      "-x264-params", "repeat-headers=1:sliced-threads=1", "-sc_threshold", "0", ...rate, ...gop];
  }
}

// ---------------- what this machine's FFmpeg can do, and which pipelines worked (remembered across restarts) ----------------
/** Run ffmpeg to completion for a short probe; resolves with its output (never rejects). */
export function probe(args: string[], ms = 6000): Promise<string> {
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
export function availableEncoders(): Promise<Set<Encoder>> {
  // a busy machine can be slow to answer: an incomplete list is used this time but not kept, so the next session asks again
  return encoderList ??= probe(["-encoders"], 15_000).then((text) => {
    if (!/\blibx264\b/.test(text)) encoderList = null;
    const have = new Set<Encoder>(["x264"]);
    if (/\bh264_nvenc\b/.test(text)) have.add("nvenc");
    if (/\bh264_amf\b/.test(text)) have.add("amf");
    if (/\bh264_qsv\b/.test(text)) have.add("qsv");
    if (/\bh264_videotoolbox\b/.test(text)) have.add("videotoolbox");
    return have;
  });
}
let gpuScale: Promise<boolean> | null = null;
/** FFmpeg 8+ can scale Desktop Duplication frames on the GPU and hand them straight to the hardware encoder. */
export const hasGpuScale = () => gpuScale ??= probe(["-filters"], 15_000).then((text) => {
  if (!/\bnullsink\b/.test(text)) gpuScale = null; // no complete answer: ask again next time
  return /\bscale_d3d11\b/.test(text);
});

/** The encoders to try, best first (a hardware one this FFmpeg has, then x264, which always works). */
export async function encoderOrder(): Promise<Encoder[]> {
  if ((process.env.DOROKO_DESKTOP_ENCODER || "").toLowerCase() === "x264") return ["x264"];
  const have = await availableEncoders();
  const hw: Encoder[] = process.platform === "win32" ? ["nvenc", "amf", "qsv"] : process.platform === "darwin" ? ["videotoolbox"] : [];
  return [...hw.filter((e) => have.has(e)), "x264"];
}

const BAD_FOR_MS = 24 * 3600_000; // a pipeline that failed is skipped for a day (a locked screen or a busy GPU can fail one that works later)
const FAILED_MEMORY_MS = 30 * 24 * 3600_000; // and remembered as "failed before" for longer, so the one that works keeps its place in front of it
type Saved = { v: 1; ffmpeg: string; good: Record<string, string>; bad: Record<string, number>; extra: Record<string, unknown> };
let saved: Saved | null = null;
function ffmpegStamp() {
  const exe = Bun.which(ffmpegBin()) ?? ffmpegBin();
  try { const st = statSync(exe); return `${exe}|${st.size}|${Math.round(st.mtimeMs)}`; } catch { return exe; }
}
const memoryFile = () => join(configDir(), "video-pipelines.json");
function memory(): Saved {
  if (saved) return saved;
  const stamp = ffmpegStamp();
  saved = { v: 1, ffmpeg: stamp, good: {}, bad: {}, extra: {} };
  try {
    const j = JSON.parse(readFileSync(memoryFile(), "utf8")) as Partial<Saved>;
    if (j?.v === 1 && j.ffmpeg === stamp) { // a different FFmpeg (updated, moved) starts over
      const now = Date.now();
      for (const [k, at] of Object.entries(j.bad ?? {})) if (typeof at === "number" && now - at < FAILED_MEMORY_MS && k.length < 80) saved.bad[k] = at;
      for (const [k, v] of Object.entries(j.good ?? {})) if (typeof v === "string" && k.length < 40 && v.length < 80) saved.good[k] = v;
      if (j.extra && typeof j.extra === "object") saved.extra = j.extra;
    }
  } catch { /* first run, or unreadable: start over */ }
  return saved;
}
function persist() { try { mkdirSync(configDir(), { recursive: true, mode: 0o700 }); writeAtomic(memoryFile(), JSON.stringify(saved)); } catch { /* memory only */ } }
/** Which capture/encoder pipelines worked or failed on this machine, so the next session (even after a restart) goes straight to one that works. */
export const pipelineMemory = {
  isBad: (key: string) => { const at = memory().bad[key]; return at !== undefined && Date.now() - at < BAD_FOR_MS; },
  /** Failed at some point (even if it may be tried again now): the remembered good pipeline may go ahead of it. */
  failedBefore: (key: string) => memory().bad[key] !== undefined,
  bad: (key: string) => { memory().bad[key] = Date.now(); persist(); },
  good: (kind: string, key: string) => { const m = memory(); delete m.bad[key]; if (m.good[kind] !== key) { m.good[kind] = key; persist(); } else if (key in m.bad) persist(); },
  lastGood: (kind: string) => memory().good[kind],
  get: <T>(name: string): T | undefined => memory().extra[name] as T | undefined,
  set: (name: string, value: unknown) => { memory().extra[name] = value; persist(); },
};

type Capture = { encoder: Encoder; stop: () => void };
export type VideoOutput = {
  packet: (packet: Buffer) => void;
  failure: (message: string) => void;
  signal: AbortSignal;
};
/** Still frames from somewhere else (the remote browser's screencast): the newest one, and a call whenever a new one arrives. */
export type FrameFeed = { latest: () => Buffer | undefined; onFrame?: (fn: () => void) => () => void };
/** `prescaled`: the input already delivers frames at the size and in the format the encoder wants (on the GPU): no software filter. */
type VideoSource = { input: string[]; frames?: FrameFeed; prescaled?: boolean };

export async function startVideoEncoder(source: VideoSource, tier: Tier, encoder: Encoder, output: VideoOutput): Promise<Capture> {
  const { signal } = output;
  signal.throwIfAborted();
  const socket = createSocket("udp4");
  let child: ReturnType<typeof spawn> | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let frameTimer: ReturnType<typeof setInterval> | undefined;
  let frameSoon: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopped = false, started = false, blocked = false;
  let stderr = "";
  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", abort);
    clearTimeout(startupTimer);
    clearInterval(frameTimer);
    clearTimeout(frameSoon);
    unsubscribe?.();
    try { socket.close(); } catch {}
    child?.stdin?.destroy();
    if (child?.exitCode === null) { try { child.kill(); } catch {} }
  };
  let rejectReady!: (error: unknown) => void;
  const abort = () => { rejectReady(signal.reason); stop(); };
  const ready = new Promise<void>((resolve, reject) => {
    rejectReady = reject;
    const fail = (message: string) => {
      if (stopped) return;
      const detail = stderr.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(-1200);
      const reason = detail ? `${message}: ${detail}` : message;
      stop();
      if (started) output.failure(reason);
      else reject(new Error(reason));
    };
    signal.addEventListener("abort", abort, { once: true });
    socket.on("error", (error) => fail(`The local video transport failed: ${error.message}`));
    socket.on("message", (packet) => {
      if (stopped) return;
      try { output.packet(packet); }
      catch (error) { fail(`Could not send the encoded video track: ${String(error)}`); return; }
      if (!started) {
        started = true;
        clearTimeout(startupTimer);
        resolve();
      }
    });
    socket.bind(0, "127.0.0.1", () => {
      if (stopped) return;
      const { frames } = source;
      // fed frames carry the time they arrived (a page that does not change sends none), so the viewer plays them when they happened
      const inputFlags = frames ? ["-use_wallclock_as_timestamps", "1", "-probesize", "32", "-analyzeduration", "0"] : ["-fflags", "+nobuffer", "-flags", "+low_delay"];
      const matrix = frames ? ":out_color_matrix=bt709" : "";
      const color = frames ? ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "iec61966-2-1"] : [];
      const filter = source.prescaled ? [] : ["-vf", `scale=w='trunc(min(${tier.maxWidth},iw)/2)*2':h=-2:flags=fast_bilinear${matrix},format=${encoder === "x264" ? "yuv420p" : "nv12"}`]; // NV12: what every hardware encoder takes (QSV takes nothing else)
      try {
        child = spawn(ffmpegBin(), [
          "-hide_banner", "-loglevel", "error", "-nostdin", ...inputFlags, ...source.input,
          "-an", ...filter, ...color, ...(frames ? ["-fps_mode", "passthrough"] : []),
          ...encoderArgs(encoder, tier),
          "-payload_type", "96", "-flush_packets", "1", "-f", "rtp", `rtp://127.0.0.1:${socket.address().port}?pkt_size=1200`,
        ], { stdio: [frames ? "pipe" : "ignore", "ignore", "pipe"], windowsHide: true });
      } catch (error) { fail(`Could not start FFmpeg (${ffmpegBin()}): ${String(error)}`); return; }
      child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
      child.once("error", (error) => fail((error as NodeJS.ErrnoException).code === "ENOENT"
        ? `FFmpeg was not found (${ffmpegBin()}). Install FFmpeg on the device, add it to the daemon PATH, or set DOROKO_FFMPEG_PATH`
        : `Could not start FFmpeg (${ffmpegBin()}): ${error.message}`));
      child.once("exit", (code, exitSignal) => fail(`FFmpeg stopped unexpectedly (exit ${code ?? exitSignal ?? "unknown"})`));
      const stdin = child.stdin;
      if (frames && stdin) {
        // A new frame goes to the encoder the moment it arrives (at most one per frame interval); while the page is still, the last one is
        // repeated at the preset's rate so the stream stays steady and the quality controller sees a healthy frame rate.
        const gap = 1000 / tier.fps;
        let last = 0;
        const push = () => {
          frameSoon = undefined;
          if (stopped || blocked) return;
          const frame = frames.latest();
          if (!frame) return;
          last = Date.now();
          blocked = !stdin.write(frame);
        };
        const kick = () => {
          if (frameSoon || stopped) return;
          const wait = last + gap - Date.now();
          if (wait <= 0) push(); else frameSoon = setTimeout(push, wait);
        };
        stdin.on("error", (error) => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") fail(error.message); });
        stdin.on("drain", () => { blocked = false; kick(); });
        unsubscribe = frames.onFrame?.(kick);
        frameTimer = setInterval(() => { if (Date.now() - last >= gap) push(); }, gap);
        push();
      }
      startupTimer = setTimeout(() => fail("FFmpeg started but produced no live video in time"), encoder === "x264" ? 15_000 : 8_000); // a busy machine can take a while to start FFmpeg
    });
  });
  try { await ready; } catch (error) { stop(); throw error; }
  return { encoder, stop };
}

/** One H.264 sender and quality controller. Capture can restart while the WebRTC connection stays open. */
export class VideoSender {
  readonly pc = new RTCPeerConnection({ iceServers: [{ urls: VIDEO_STUN }], codecs: VIDEO_CODECS });
  private track = new MediaStreamTrack({ kind: "video" });
  private quality = new QualityController(START_TIER);
  private ctl?: RTCDataChannel;
  private capture?: Capture;
  private lifetime = new AbortController();
  private switching?: Promise<void>;
  private revision = 0;
  private applied = 0;
  private activeTier = START_TIER;
  private lastStats = 0;
  private sentPacket = false;
  private live = false;
  private errorSent = false;
  private pendingError?: string;

  /**
   * `prepare`: work that picks how to capture (probing the machine), started with the answer so it overlaps the network setup.
   * `onFailure(message, starting)`: capture could not start (`starting`), or stopped later.
   */
  constructor(private startCapture: (tier: Tier, output: VideoOutput) => Promise<Capture>, private onFailure: (message: string, starting: boolean) => void,
    private prepare?: () => Promise<unknown>) {}

  /**
   * The answer goes back as soon as the network side is ready; capture starts when the connection opens. Encoding earlier would only
   * lose the first key frame (nothing can be sent before the connection is up), and the viewer would wait for the next one.
   */
  async answer(sdp: string) {
    this.pc.connectionStateChange.subscribe((state) => {
      if (state !== "connected" || this.live || this.lifetime.signal.aborted) return;
      this.live = true;
      void this.refresh().catch((error) => {
        if (!this.lifetime.signal.aborted) this.onFailure(error instanceof Error ? error.message : String(error), !this.capture);
      });
    });
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    this.lifetime.signal.throwIfAborted();
    this.pc.addTrack(this.track);
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    this.lifetime.signal.throwIfAborted();
    void this.prepare?.().catch(() => {}); // failures show up when capture starts
    await waitForIceGathering(this.pc);
    this.lifetime.signal.throwIfAborted();
    const answer = this.pc.localDescription?.sdp;
    if (!validDesktopSdp(answer)) throw new Error("The WebRTC video answer was incomplete or did not negotiate H.264.");
    return answer;
  }

  refresh() {
    if (!this.live) return Promise.resolve(); // a quality change before the connection opened: applied when capture starts
    this.revision++;
    return this.switching ??= this.applyCapture().finally(() => { this.switching = undefined; });
  }

  /** Tell the viewer why the video ends (over the control channel, which stays open until then). */
  reportError(message: string) {
    const text = JSON.stringify({ t: "error", message: message.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 500) });
    if (this.ctl?.readyState === "open") { try { this.ctl.send(text); this.errorSent = true; } catch {} }
    else this.pendingError = text;
  }

  private async applyCapture() {
    const signal = this.lifetime.signal;
    while (!signal.aborted && (this.applied !== this.revision || this.activeTier !== this.quality.tier)) {
      const revision = this.revision, index = this.quality.tier;
      this.capture?.stop();
      let first = true;
      const capture = await this.startCapture(TIERS[index]!, {
        signal,
        failure: (message) => this.onFailure(message, false),
        packet: (packet) => {
          if (first && this.sentPacket) {
            this.track.notifySourceChanged({ sequenceNumber: packet.readUInt16BE(2), timestamp: packet.readUInt32BE(4) });
          }
          this.track.writeRtp(packet);
          first = false;
          this.sentPacket = true;
        },
      });
      if (signal.aborted) { capture.stop(); return; }
      this.capture = capture;
      this.activeTier = index;
      this.applied = revision;
      this.replyQuality();
    }
  }

  get encoder() { return this.capture?.encoder; }

  attachControl(channel: RTCDataChannel) {
    if (channel.label !== "ctl" || this.ctl || this.lifetime.signal.aborted) return false;
    this.ctl = channel;
    let windowStart = Date.now(), count = 0;
    channel.onMessage.subscribe((data) => {
      if (this.lifetime.signal.aborted) return;
      const now = Date.now();
      if (now - windowStart >= 1000) { windowStart = now; count = 0; }
      if (++count > 20) return;
      const message = parseCtl(data);
      if (!message) return;
      let next: number | null = null;
      if (message.t === "quality") next = this.quality.set(message.level, now);
      else if (!this.switching && now - this.lastStats >= 1000) {
        this.lastStats = now;
        next = this.quality.feed(message, now);
      }
      if (next !== null && next !== this.activeTier) {
        void this.refresh().catch((error) => { if (!this.lifetime.signal.aborted) this.onFailure(`Could not change the video quality: ${String(error)}`, false); });
      } else if (message.t === "quality") this.replyQuality();
    });
    channel.onopen = () => {
      if (this.pendingError) { try { channel.send(this.pendingError); this.errorSent = true; } catch {} this.pendingError = undefined; }
      this.replyQuality();
    };
    return true;
  }

  private replyQuality() {
    try {
      if (this.ctl?.readyState === "open" && this.capture) {
        this.ctl.send(JSON.stringify({ t: "quality", tier: this.activeTier, auto: this.quality.manual === null, encoder: this.capture.encoder }));
      }
    } catch {}
  }

  stop() {
    this.lifetime.abort();
    this.capture?.stop();
    this.track.stop();
    const close = () => void this.pc.close().catch(() => {});
    if (this.errorSent) setTimeout(close, 300); else close(); // let the reason reach the viewer first
  }
}
