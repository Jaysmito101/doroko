// Regenerates the PNG app icons from web/icon.svg (the SVG stays the source of truth). Needs puppeteer-core and Chrome/Edge, like ui-check:
//   bun add -d puppeteer-core   (once)   then   bun scripts/make-icons.ts
// Outputs into web/: icon-192.png, icon-512.png (transparent corners), icon-maskable-512.png (full bleed, glyph inside the safe zone),
// apple-touch-icon.png (180px, full bleed and opaque: iOS draws its own rounded corners and turns transparency black).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
let puppeteer: any;
try { puppeteer = (await import("puppeteer-core")).default; } catch { console.log("make-icons: puppeteer-core is not installed (bun add -d puppeteer-core)"); process.exit(1); }
const exe = [process.env.CHROME_PATH, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter(Boolean).find((p) => existsSync(p as string));
if (!exe) { console.log("make-icons: no Chrome/Edge/Chromium found (set CHROME_PATH)"); process.exit(1); }

const svg = readFileSync(join(root, "web", "icon.svg"), "utf8");
const glyph = svg.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "").replace(/<rect[^>]*\/>/, ""); // everything but the background tile
const BG = "#0a0b0d";

const variants: { file: string; size: number; html: (s: number) => string; transparent: boolean }[] = [
  { file: "icon-192.png", size: 192, transparent: true, html: (s) => `<img src="data:image/svg+xml;utf8,${encodeURIComponent(svg)}" width="${s}" height="${s}">` },
  { file: "icon-512.png", size: 512, transparent: true, html: (s) => `<img src="data:image/svg+xml;utf8,${encodeURIComponent(svg)}" width="${s}" height="${s}">` },
  // maskable: the platform may crop to a circle or squircle, so the glyph must sit inside the central ~60% and the tile must reach every edge
  { file: "icon-maskable-512.png", size: 512, transparent: false, html: (s) => full(s, 0.6) },
  // apple-touch-icon: opaque and square; iOS rounds it itself
  { file: "apple-touch-icon.png", size: 180, transparent: false, html: (s) => full(s, 0.78) },
];
function full(s: number, scale: number) {
  const inner = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="${s}" height="${s}"><rect width="512" height="512" fill="${BG}"/><g transform="translate(${256 - 256 * scale} ${256 - 256 * scale}) scale(${scale})">${glyph}</g></svg>`;
  return `<img src="data:image/svg+xml;utf8,${encodeURIComponent(inner)}" width="${s}" height="${s}">`;
}

const browser = await puppeteer.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });
try {
  for (const v of variants) {
    const page = await browser.newPage();
    await page.setViewport({ width: v.size, height: v.size, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html><body style="margin:0;background:transparent">${v.html(v.size)}</body>`);
    await page.evaluate(() => Promise.all([...document.images].map((i) => (i.complete ? 0 : new Promise((r) => { i.onload = r; })))));
    const buf: Uint8Array = await page.screenshot({ type: "png", omitBackground: v.transparent, clip: { x: 0, y: 0, width: v.size, height: v.size } });
    writeFileSync(join(root, "web", v.file), buf);
    console.log(`wrote web/${v.file} (${v.size}x${v.size}, ${buf.length} bytes)`);
    await page.close();
  }
} finally { await browser.close(); }
