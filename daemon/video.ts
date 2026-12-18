import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { MediaStreamTrack, RTCPeerConnection, useH264, type RTCDataChannel } from "werift";
import { QualityController, TIERS, parseCtl, type Tier } from "../shared/desktopquality.ts";
import { validDesktopSdp } from "../shared/protocol.ts";
import { VIDEO_STUN } from "../shared/video.ts";

const ICE_GATHER_MS = 15_000;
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
    else if (/^a=candidate:/m.test(have)) early = setTimeout(finish, 2500);
    const candidate = pc.onIceCandidate.subscribe((value) => {
      if (!value?.candidate) return;
      if (/ typ srflx /.test(value.candidate)) { clearTimeout(early); early = setTimeout(finish, 250); }
      else early ??= setTimeout(finish, 2500);
    });
  });
}

export type Encoder = "nvenc" | "amf" | "qsv" | "videotoolbox" | "x264";
export const ffmpegBin = () => process.env.DOROKO_FFMPEG_PATH || "ffmpeg";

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

type Capture = { encoder: Encoder; stop: () => void };
export type VideoOutput = {
  packet: (packet: Buffer) => void;
  failure: (message: string) => void;
  signal: AbortSignal;
};
type VideoSource = { input: string[]; readPng?: () => Buffer | undefined };

export async function startVideoEncoder(source: VideoSource, tier: Tier, encoder: Encoder, output: VideoOutput): Promise<Capture> {
  const { signal } = output;
  signal.throwIfAborted();
  const socket = createSocket("udp4");
  let child: ReturnType<typeof spawn> | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let frameTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false, started = false, blocked = false;
  let stderr = "";
  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", abort);
    clearTimeout(startupTimer);
    clearInterval(frameTimer);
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
      const { readPng } = source;
      const inputFlags = readPng ? ["-probesize", "32", "-analyzeduration", "0"] : ["-fflags", "+nobuffer", "-flags", "+low_delay"];
      const matrix = readPng ? ":out_color_matrix=bt709" : "";
      const color = readPng ? ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "iec61966-2-1"] : [];
      try {
        child = spawn(ffmpegBin(), [
          "-hide_banner", "-loglevel", "error", "-nostdin", ...inputFlags, ...source.input,
          "-an", "-vf", `scale=w='trunc(min(${tier.maxWidth},iw)/2)*2':h=-2:flags=fast_bilinear${matrix},format=yuv420p`, ...color,
          ...encoderArgs(encoder, tier),
          "-payload_type", "96", "-flush_packets", "1", "-f", "rtp", `rtp://127.0.0.1:${socket.address().port}?pkt_size=1200`,
        ], { stdio: [readPng ? "pipe" : "ignore", "ignore", "pipe"], windowsHide: true });
      } catch (error) { fail(`Could not start FFmpeg (${ffmpegBin()}): ${String(error)}`); return; }
      child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
      child.once("error", (error) => fail((error as NodeJS.ErrnoException).code === "ENOENT"
        ? `FFmpeg was not found (${ffmpegBin()}). Install FFmpeg on the device, add it to the daemon PATH, or set DOROKO_FFMPEG_PATH`
        : `Could not start FFmpeg (${ffmpegBin()}): ${error.message}`));
      child.once("exit", (code, exitSignal) => fail(`FFmpeg stopped unexpectedly (exit ${code ?? exitSignal ?? "unknown"})`));
      const stdin = child.stdin;
      if (readPng && stdin) {
        stdin.on("error", (error) => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") fail(error.message); });
        stdin.on("drain", () => { blocked = false; });
        frameTimer = setInterval(() => {
          const frame = !blocked && readPng();
          if (frame) blocked = !stdin.write(frame);
        }, 1000 / tier.fps);
      }
      startupTimer = setTimeout(() => fail("FFmpeg started but produced no live video in time"), encoder === "x264" ? 10_000 : 6_000);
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

  constructor(private startCapture: (tier: Tier, output: VideoOutput) => Promise<Capture>, private onFailure: (message: string) => void) {}

  async answer(sdp: string) {
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    this.lifetime.signal.throwIfAborted();
    this.pc.addTrack(this.track);
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    this.lifetime.signal.throwIfAborted();
    await Promise.all([waitForIceGathering(this.pc), this.refresh()]);
    const answer = this.pc.localDescription?.sdp;
    if (!validDesktopSdp(answer)) throw new Error("The WebRTC video answer was incomplete or did not negotiate H.264.");
    return answer;
  }

  refresh() {
    this.revision++;
    return this.switching ??= this.applyCapture().finally(() => { this.switching = undefined; });
  }

  private async applyCapture() {
    const signal = this.lifetime.signal;
    while (!signal.aborted && (this.applied !== this.revision || this.activeTier !== this.quality.tier)) {
      const revision = this.revision, index = this.quality.tier;
      this.capture?.stop();
      let first = true;
      const capture = await this.startCapture(TIERS[index]!, {
        signal,
        failure: this.onFailure,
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
        void this.refresh().catch((error) => { if (!this.lifetime.signal.aborted) this.onFailure(`Could not change the video quality: ${String(error)}`); });
      } else if (message.t === "quality") this.replyQuality();
    });
    channel.onopen = () => this.replyQuality();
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
    void this.pc.close().catch(() => {});
  }
}
