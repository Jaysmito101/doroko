import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { TIERS } from "../shared/desktopquality.ts";
import { encoderArgs, ffmpegBin, startVideoEncoder } from "./video.ts";
import { scaledSize } from "./desktop.ts";

const available = spawnSync(ffmpegBin(), ["-hide_banner", "-version"], { windowsHide: true }).status === 0;
const tier = TIERS[1]!;

(available ? test : test.skip)("the shared video encoder streams fed JPEG frames as H.264 RTP", async () => {
  const image = spawnSync(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180", "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"], { windowsHide: true });
  expect(image.status).toBe(0);
  const packets: Buffer[] = [];
  const input = ["-f", "image2pipe", "-framerate", String(tier.fps), "-c:v", "mjpeg", "-i", "pipe:0"];
  const encoder = await startVideoEncoder({ input, frames: { latest: () => image.stdout } }, tier, "x264", {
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

test("hardware encoders are told not to hold frames back, and key frames come every second", () => {
  const nv = encoderArgs("nvenc", tier).join(" ");
  expect(nv).toContain("-delay 0");
  expect(nv).toContain("-zerolatency 1");
  expect(nv).toContain("-tune ull");
  expect(encoderArgs("qsv", tier).join(" ")).toContain("-async_depth 1");
  for (const enc of ["nvenc", "amf", "qsv", "videotoolbox", "x264"] as const) expect(encoderArgs(enc, tier).join(" ")).toContain(`-g ${tier.fps} `);
});

test("the GPU scaler gets an even size that keeps the display's shape", () => {
  expect(scaledSize(1920, 1080, 1600)).toEqual({ w: 1600, h: 900 });
  expect(scaledSize(1366, 768, 1920)).toEqual({ w: 1366, h: 768 });
  expect(scaledSize(2560, 1600, 1281)).toEqual({ w: 1280, h: 800 });
  const odd = scaledSize(1279, 721, 1920);
  expect(odd.w % 2 + odd.h % 2).toBe(0);
});
