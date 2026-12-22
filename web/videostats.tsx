import { Fragment } from "preact";
import type { VideoStats } from "./video.ts";

const ms = (v?: number) => (v === undefined || !Number.isFinite(v) ? "–" : `${Math.round(v)} ms`);
const rate = (kbps: number) => (kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`);

/**
 * Where the time goes, for remote desktop and the remote browser: the network (half the round trip), frames waiting in this browser's
 * jitter buffer, and decoding. Capture and encoding on the device come on top (a few frames at most with the real-time settings).
 */
export function VideoStatsPanel({ rx, encoder }: { rx: VideoStats | null; encoder?: string }) {
  if (!rx) return <div class="vstats" role="status">Measuring…</div>;
  const here = rx.rttMs !== undefined ? rx.rttMs / 2 + (rx.bufferMs ?? 0) + (rx.decodeMs ?? 0) : undefined;
  const rows: [string, string][] = [
    ["Route", rx.route === "relay" ? "TURN relay" : rx.route === "direct" ? "Direct" : "–"],
    ["Round trip", ms(rx.rttMs)],
    ["Jitter buffer", ms(rx.bufferMs)],
    ["Decode", ms(rx.decodeMs)],
    ["Network + playout", ms(here)],
    ["Frames", `${Math.round(rx.fps)} fps${rx.dropped ? ` · ${rx.dropped} dropped` : ""}${rx.freezes ? ` · ${rx.freezes} freezes` : ""}`],
    ["Bitrate", rate(rx.kbps)],
    ["Loss", `${rx.loss.toFixed(1)}%`],
    ["Picture", rx.w ? `${rx.w}×${rx.h}` : "–"],
    ["Encoder", encoder || "–"],
    ["Decoder", rx.decoder || "–"],
  ];
  return <dl class="vstats" aria-label="Video statistics">
    {rows.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}
  </dl>;
}
