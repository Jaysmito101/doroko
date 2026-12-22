import { TIERS } from "../shared/desktopquality.ts";
import { validDesktopSdp } from "../shared/protocol.ts";
import { VIDEO_STUN } from "../shared/video.ts";

export function createVideoReceiver() {
  if (typeof RTCPeerConnection === "undefined") throw new Error("This browser does not support WebRTC video.");
  const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs.filter((codec) =>
    codec.mimeType.toLowerCase() === "video/h264" && /(?:^|;)\s*packetization-mode=1(?:;|$)/i.test(codec.sdpFmtpLine ?? "")) ?? [];
  if (!codecs.length) throw new Error("This browser does not have an H.264 WebRTC decoder available.");
  const baseline = codecs.filter((codec) => /profile-level-id=42/i.test(codec.sdpFmtpLine ?? ""));
  const pc = new RTCPeerConnection({ iceServers: [{ urls: VIDEO_STUN }] });
  try {
    pc.addTransceiver("video", { direction: "recvonly" }).setCodecPreferences(baseline.length ? baseline : codecs);
    const ctl = pc.createDataChannel("ctl", { ordered: true });
    return { pc, ctl };
  } catch (error) {
    pc.close();
    throw error;
  }
}

/** Waits for ICE candidates (the offer is sent once, no trickle). Stops early once a public (srflx) candidate is in, or
 *  1 s after the first candidate, instead of waiting out slow interfaces and STUN retries. */
function waitForIce(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let early: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer); clearTimeout(early);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      resolve();
    };
    const onState = () => { if (pc.iceGatheringState === "complete") finish(); };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate) return;
      if (/ typ srflx /.test(event.candidate.candidate)) { clearTimeout(early); early = setTimeout(finish, 250); }
      else early ??= setTimeout(finish, 1000);
    };
    const timer = setTimeout(() => {
      clearTimeout(early);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      reject(new Error("The browser could not finish WebRTC network setup. Check that STUN traffic is allowed, then retry."));
    }, 20_000);
    pc.addEventListener("icegatheringstatechange", onState);
    pc.addEventListener("icecandidate", onCandidate);
  });
}

export async function makeVideoOffer(pc: RTCPeerConnection) {
  await pc.setLocalDescription(await pc.createOffer());
  await waitForIce(pc);
  const sdp = pc.localDescription?.sdp;
  if (!validDesktopSdp(sdp)) throw new Error("The browser offer did not contain a valid secure H.264 video track.");
  return sdp;
}

/**
 * What this browser receives, over the last couple of seconds. The delays are where the time goes on this side: the network round trip,
 * the jitter buffer (frames waiting to be played), and decoding. `route`: straight between the two ends, or through a TURN relay.
 */
export type VideoStats = {
  fps: number; kbps: number; loss: number; w: number; h: number;
  rttMs?: number; bufferMs?: number; decodeMs?: number; dropped?: number; freezes?: number; route?: "direct" | "relay"; decoder?: string;
};

export function reportVideoStats(pc: RTCPeerConnection, ctl: RTCDataChannel, onSample?: (sample: VideoStats) => void) {
  type Snap = { t: number; rcv: number; lost: number; frames: number; bytes: number; jbDelay: number; jbOut: number; decodeTime: number; dropped: number; freezes: number };
  let last: Snap | undefined;
  let stopped = false;
  const timer = setInterval(async () => {
    if (pc.connectionState !== "connected") { last = undefined; return; }
    try {
      const report = await pc.getStats();
      if (stopped) return;
      let video: any;
      let pairId: string | undefined;
      report.forEach((entry: any) => {
        if (entry.type === "inbound-rtp" && (entry.kind === "video" || entry.mediaType === "video")) video = entry;
        if (entry.type === "transport" && entry.selectedCandidatePairId) pairId = entry.selectedCandidatePairId;
      });
      if (!video) return;
      let pair: any = pairId ? report.get(pairId) : undefined;
      if (!pair) report.forEach((entry: any) => { if (entry.type === "candidate-pair" && entry.nominated && entry.state === "succeeded") pair = entry; });
      const kind = (id?: string) => (id ? (report.get(id) as any)?.candidateType : undefined);
      const route = pair ? (kind(pair.localCandidateId) === "relay" || kind(pair.remoteCandidateId) === "relay" ? "relay" as const : "direct" as const) : undefined;
      const cur: Snap = {
        t: performance.now(), rcv: video.packetsReceived ?? 0, lost: Math.max(0, video.packetsLost ?? 0),
        frames: video.framesDecoded ?? 0, bytes: video.bytesReceived ?? 0,
        jbDelay: video.jitterBufferDelay ?? 0, jbOut: video.jitterBufferEmittedCount ?? 0, decodeTime: video.totalDecodeTime ?? 0,
        dropped: video.framesDropped ?? 0, freezes: video.freezeCount ?? 0,
      };
      const previous = last;
      last = cur;
      if (!previous || cur.t - previous.t <= 500) return;
      const secs = (cur.t - previous.t) / 1000;
      const got = Math.max(0, cur.rcv - previous.rcv), lost = Math.max(0, cur.lost - previous.lost);
      const loss = got + lost > 0 ? 100 * lost / (got + lost) : 0;
      const decoded = Math.max(0, cur.frames - previous.frames);
      const fps = Math.min(240, decoded / secs);
      const kbps = Math.max(0, (cur.bytes - previous.bytes) * 8 / secs / 1000);
      const out = cur.jbOut - previous.jbOut;
      onSample?.({
        loss, fps, kbps, w: video.frameWidth ?? 0, h: video.frameHeight ?? 0, route, decoder: typeof video.decoderImplementation === "string" ? video.decoderImplementation.slice(0, 40) : undefined,
        rttMs: typeof pair?.currentRoundTripTime === "number" ? pair.currentRoundTripTime * 1000 : undefined,
        bufferMs: out > 0 ? (cur.jbDelay - previous.jbDelay) / out * 1000 : undefined,
        decodeMs: decoded > 0 ? (cur.decodeTime - previous.decodeTime) / decoded * 1000 : undefined,
        dropped: Math.max(0, cur.dropped - previous.dropped), freezes: Math.max(0, cur.freezes - previous.freezes),
      });
      if (ctl.readyState === "open") ctl.send(JSON.stringify({ t: "stats", loss: +loss.toFixed(2), fps: +fps.toFixed(1), kbps: Math.round(kbps) }));
    } catch { /* the next tick tries again */ }
  }, 2000);
  return () => { stopped = true; clearInterval(timer); };
}

export function chooseVideoQuality(ctl: RTCDataChannel | undefined, value: string) {
  if (ctl?.readyState !== "open") return;
  try { ctl.send(JSON.stringify({ t: "quality", level: value === "auto" ? "auto" : Number(value) })); } catch {}
}

export function videoQualityOptions(tier: number) {
  return [
    { value: "auto", label: "Auto", hint: `now ${TIERS[tier]!.name}` },
    ...TIERS.map((t, i) => ({ value: String(i), label: t.name, hint: `${t.maxWidth}px · ${t.fps} fps` })),
  ];
}
