import { describe, expect, test } from "bun:test";
import { imageDimensions, matchWindow, prepareInspectImage, type WindowInfo } from "./capture.ts";

describe("capture helpers", () => {
  test("imageDimensions extracts PNG and JPEG dimensions from headers", () => {
    const png = Buffer.alloc(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png.writeUInt32BE(1920, 16);
    png.writeUInt32BE(1080, 20);
    expect(imageDimensions(png)).toEqual({ width: 1920, height: 1080 });

    const jpg = Buffer.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, // SOF0: h=720 (0x02d0), w=1280 (0x0500)
      0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
      0xff, 0xd9,
    ]);
    expect(imageDimensions(jpg)).toEqual({ width: 1280, height: 720 });
    expect(imageDimensions(Buffer.from("plain text"))).toEqual({});
  });

  test("matchWindow picks exact id, exact title, active match, or substring cleanly", () => {
    const wins: WindowInfo[] = [
      { id: "1001", title: "Settings - Chrome", process: "chrome", pid: 10, bounds: { left: 0, top: 0, width: 800, height: 600 }, minimized: false, active: false },
      { id: "1002", title: "Doroko - Chrome", process: "chrome", pid: 11, bounds: { left: 20, top: 20, width: 1200, height: 800 }, minimized: false, active: true },
      { id: "1003", title: "Terminal", process: "WindowsTerminal", pid: 12, bounds: { left: 0, top: 0, width: 900, height: 700 }, minimized: true, active: false },
    ];
    expect(matchWindow(wins, { windowId: "1001" }).title).toBe("Settings - Chrome");
    expect(matchWindow(wins, { windowId: "0x3e9" }).title).toBe("Settings - Chrome"); // 1001 in hex
    expect(matchWindow(wins, { title: "chrome" }).id).toBe("1002"); // active preferred
    expect(matchWindow(wins, { title: "settings - chrome" }).id).toBe("1001"); // exact preferred over active
    expect(matchWindow(wins, { title: "WindowsTerminal" }).id).toBe("1003"); // falls back to minimized list
    expect(() => matchWindow(wins, { title: "nonexistent" })).toThrow(/No open window matching/);
    expect(() => matchWindow(wins, {})).toThrow(/Provide either windowId or title/);
  });

  test("prepareInspectImage keeps small images unchanged", async () => {
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const out = await prepareInspectImage(tinyPng, "image/png");
    expect(out.mimeType).toBe("image/png");
    expect(out.data).toBe(tinyPng.toString("base64"));
  });
});
