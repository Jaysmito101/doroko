import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { TIERS } from "../shared/desktopquality.ts";
import { ffmpegBin, startVideoEncoder } from "./video.ts";

const available = spawnSync(ffmpegBin(), ["-hide_banner", "-version"], { windowsHide: true }).status === 0;
const tier = TIERS[1]!;

(available ? test : test.skip)("the shared video encoder streams PNG frames as H.264 RTP", async () => {
  const image = spawnSync(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"], { windowsHide: true });
  expect(image.status).toBe(0);
  const packets: Buffer[] = [];
  const input = ["-f", "image2pipe", "-framerate", String(tier.fps), "-c:v", "png", "-i", "pipe:0"];
  const encoder = await startVideoEncoder({ input, readPng: () => image.stdout }, tier, "x264", {
    packet: (packet) => packets.push(packet),
    failure: (message) => { throw new Error(message); },
    signal: new AbortController().signal,
  });
  try {
    expect(packets[0]![0]! >> 6).toBe(2);
    expect(packets[0]![1]! & 127).toBe(96);
  } finally { encoder.stop(); }
}, 15_000);

test("reports an unavailable FFmpeg executable", async () => {
  const previous = process.env.DOROKO_FFMPEG_PATH;
  process.env.DOROKO_FFMPEG_PATH = "doroko-nonexistent-ffmpeg";
  try {
    await expect(startVideoEncoder({ input: [] }, tier, "x264", {
      packet: () => {},
      failure: () => {},
      signal: new AbortController().signal,
    })).rejects.toThrow(/FFmpeg was not found/);
  } finally {
    if (previous === undefined) delete process.env.DOROKO_FFMPEG_PATH;
    else process.env.DOROKO_FFMPEG_PATH = previous;
  }
});
