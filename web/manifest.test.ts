import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = import.meta.dir;
const png = (f: string) => { const b = readFileSync(join(dir, f)); return { magic: b.subarray(0, 8).toString("hex"), w: b.readUInt32BE(16), h: b.readUInt32BE(20), colorType: b[25] ?? -1 }; };
const manifest = JSON.parse(readFileSync(join(dir, "manifest.webmanifest"), "utf8"));
const html = readFileSync(join(dir, "index.html"), "utf8");

describe("installable web app", () => {
  test("every manifest icon exists, and each PNG really has the size it claims", () => {
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);
    for (const i of manifest.icons) {
      const f = String(i.src).replace(/^\.\//, "");
      expect(existsSync(join(dir, f))).toBe(true);
      if (i.type === "image/png") {
        const p = png(f);
        expect(p.magic).toBe("89504e470d0a1a0a");
        expect(`${p.w}x${p.h}`).toBe(i.sizes);
      }
    }
  });
  test("there is a 192 and a 512 icon for installing, and a maskable one that is opaque", () => {
    const sizes = manifest.icons.filter((i: any) => i.type === "image/png" && /any/.test(i.purpose)).map((i: any) => i.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    const m = manifest.icons.find((i: any) => i.purpose === "maskable");
    expect(m).toBeTruthy();
    expect([2, 3].includes(png(String(m.src).replace(/^\.\//, "")).colorType)).toBe(true); // truecolour without an alpha channel: nothing transparent for the platform's mask to cut into
  });
  test("iOS gets a PNG home-screen icon (it ignores SVG ones), opaque and 180px", () => {
    const m = /<link rel="apple-touch-icon" href="\.\/([^"]+)"/.exec(html);
    expect(m).not.toBeNull();
    expect(m![1]!.endsWith(".png")).toBe(true);
    const p = png(m![1]!);
    expect(p.w).toBe(180); expect(p.h).toBe(180);
    expect([2, 3].includes(p.colorType)).toBe(true);
  });
  test("the page is set up for a phone: viewport-fit, standalone display, theme colour", () => {
    expect(html).toContain("viewport-fit=cover");
    expect(manifest.display).toBe("standalone");
    expect(html).toContain('name="theme-color"');
  });
});
