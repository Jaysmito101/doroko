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
 *  2.5s after the first candidate, instead of waiting out slow interfaces and STUN retries. */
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
      else early ??= setTimeout(finish, 2500);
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

export type VideoStats = { fps: number; kbps: number; loss: number; w: number; h: number };

export function reportVideoStats(pc: RTCPeerConnection, ctl: RTCDataChannel, onSample?: (sample: VideoStats) => void) {
  let last: { t: number; rcv: number; lost: number; frames: number; bytes: number } | undefined;
  let stopped = false;
  const timer = setInterval(async () => {
    if (pc.connectionState !== "connected") { last = undefined; return; }
    try {
      const report = await pc.getStats();
      if (stopped) return;
      let video: RTCInboundRtpStreamStats | undefined;
      report.forEach((entry) => { if (entry.type === "inbound-rtp" && (entry.kind === "video" || entry.mediaType === "video")) video = entry; });
      if (!video) return;
      const cur = {
        t: performance.now(), rcv: video.packetsReceived ?? 0, lost: Math.max(0, video.packetsLost ?? 0),
        frames: video.framesDecoded ?? 0, bytes: video.bytesReceived ?? 0,
      };
      const previous = last;
      last = cur;
      if (!previous || cur.t - previous.t <= 500) return;
      const secs = (cur.t - previous.t) / 1000;
      const got = Math.max(0, cur.rcv - previous.rcv), lost = Math.max(0, cur.lost - previous.lost);
      const loss = got + lost > 0 ? 100 * lost / (got + lost) : 0;
      const fps = Math.min(240, Math.max(0, (cur.frames - previous.frames) / secs));
      const kbps = Math.max(0, (cur.bytes - previous.bytes) * 8 / secs / 1000);
      onSample?.({ loss, fps, kbps, w: video.frameWidth ?? 0, h: video.frameHeight ?? 0 });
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
