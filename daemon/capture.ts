import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import screenshot from "screenshot-desktop";

/**
 * Local screen, window and video capture helpers for coding agents via the Doroko bridge.
 * All subprocess inputs go through argv arrays or stdin (never shell string interpolation),
 * and every temporary capture folder is removed once read.
 */

export type DisplayInfo = {
  id: string;
  name: string;
  primary: boolean;
  width?: number;
  height?: number;
  left: number;
  top: number;
  offsetX: number;
  offsetY: number;
  index: number;
};

export type WindowBounds = { left: number; top: number; width: number; height: number };

export type WindowInfo = {
  id: string;
  title: string;
  process?: string;
  pid?: number;
  bounds: WindowBounds;
  minimized: boolean;
  active: boolean;
};

export type Region = { x: number; y: number; width: number; height: number };
export type ImageFormat = "png" | "jpeg";
export type VideoFormat = "mp4" | "webm";

export const CAPTURE_MAX_BYTES = 20 * 1024 * 1024;
const INSPECT_TARGET_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_FPS = 15;
const DEFAULT_MAX_WIDTH = 1280;
const MAX_DIMENSION = 7680;

const ffmpegBin = () => process.env.DOROKO_FFMPEG_PATH || "ffmpeg";
const cleanLine = (s: string, max = 200) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "doroko-cap-"));
  return fn(dir).finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
}

function runCmd(cmd: string, args: string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      return reject(e);
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill(); } catch {}
          reject(new Error(`${cmd} timed out after ${Math.round(opts.timeoutMs! / 1000)}s`));
        }, opts.timeoutMs)
      : undefined;

    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString("utf8").trim(),
      });
    });
    if (opts.stdin !== undefined) {
      child.stdin?.write(opts.stdin);
    }
    child.stdin?.end();
  });
}

async function runPowerShell(script: string, timeoutMs = 15_000): Promise<string> {
  const res = await runCmd(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"],
    { stdin: script, timeoutMs },
  );
  if (res.code !== 0) {
    throw new Error(cleanLine(res.stderr || res.stdout.toString("utf8") || `PowerShell exited ${res.code}`, 500));
  }
  return res.stdout.toString("utf8").trim();
}

async function runFfmpeg(args: string[], timeoutMs = 60_000): Promise<void> {
  let res: { code: number; stdout: Buffer; stderr: string };
  try {
    res = await runCmd(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", ...args], { timeoutMs });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(`FFmpeg was not found (${ffmpegBin()}). Install FFmpeg on the device, add it to PATH, or set DOROKO_FFMPEG_PATH.`);
    }
    throw e;
  }
  if (res.code !== 0) {
    throw new Error(`FFmpeg failed (exit ${res.code})${res.stderr ? `: ${cleanLine(res.stderr, 400)}` : ""}`);
  }
}

/** Read PNG or JPEG pixel dimensions directly from header bytes when present. */
export function imageDimensions(buf: Buffer): { width?: number; height?: number } {
  // PNG: IHDR starts at byte 16 (width BE u32, height BE u32)
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  // JPEG: scan SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15 markers
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > buf.length) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        const h = buf.readUInt16BE(i + 5), w = buf.readUInt16BE(i + 7);
        if (w > 0 && h > 0) return { width: w, height: h };
      }
      i += 2 + len;
    }
  }
  return {};
}

// ---------------- displays ----------------
export async function listDisplays(): Promise<DisplayInfo[]> {
  const displays = await screenshot.listDisplays();
  return displays.slice(0, 32).map((d, index) => {
    const det = d as typeof d & { primary?: boolean; width?: number; height?: number; left?: number; top?: number; offsetX?: number; offsetY?: number };
    const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return {
      id: cleanLine(String(d.id), 128),
      name: cleanLine(String(d.name || `Display ${index + 1}`), 100),
      primary: det.primary === true,
      width: n(det.width) || undefined,
      height: n(det.height) || undefined,
      left: n(det.left),
      top: n(det.top),
      offsetX: n(det.offsetX ?? det.left),
      offsetY: n(det.offsetY ?? det.top),
      index: Number.isSafeInteger(Number(d.id)) ? Number(d.id) : index,
    };
  });
}

function matchDisplay(displays: DisplayInfo[], spec?: string): DisplayInfo | undefined {
  if (!displays.length) return undefined;
  if (!spec || spec === "primary") return displays.find((d) => d.primary) ?? displays[0];
  const low = spec.toLowerCase();
  return displays.find((d) => d.id.toLowerCase() === low || d.name.toLowerCase() === low)
    ?? (/^\d+$/.test(spec) ? displays[Number(spec)] : undefined)
    ?? displays.find((d) => d.name.toLowerCase().includes(low));
}

// ---------------- windows ----------------
const PS_WIN_TYPE = `
Add-Type -Language CSharp @"
using System;
using System.Text;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class DorokoWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int cb);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out int val, int cb);

  public static RECT Bounds(IntPtr hWnd) {
    RECT r;
    if (DwmGetWindowAttribute(hWnd, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0 && r.Right > r.Left && r.Bottom > r.Top) return r;
    GetWindowRect(hWnd, out r);
    return r;
  }

  public static List<object> List() {
    var fg = GetForegroundWindow();
    var res = new List<object>();
    EnumWindows((h, _) => {
      if (!IsWindowVisible(h)) return true;
      int cloaked = 0;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      int len = GetWindowTextLength(h);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(h, sb, sb.Capacity);
      string title = sb.ToString().Trim();
      if (string.IsNullOrEmpty(title)) return true;
      bool min = IsIconic(h);
      RECT r = Bounds(h);
      int w = Math.Max(0, r.Right - r.Left);
      int hgt = Math.Max(0, r.Bottom - r.Top);
      if (!min && (w <= 0 || hgt <= 0)) return true;
      uint pid = 0; GetWindowThreadProcessId(h, out pid);
      string proc = "";
      try { proc = Process.GetProcessById((int)pid).ProcessName; } catch {}
      res.Add(new {
        id = h.ToInt64().ToString(),
        title = title,
        process = proc,
        pid = (int)pid,
        minimized = min,
        active = h == fg,
        bounds = new { left = r.Left, top = r.Top, width = w, height = hgt }
      });
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
"@
`;

async function listWindowsWin32(): Promise<WindowInfo[]> {
  const out = await runPowerShell(`${PS_WIN_TYPE}\nConvertTo-Json -InputObject @([DorokoWin]::List()) -Depth 4 -Compress\n`);
  if (!out) return [];
  const raw = JSON.parse(out);
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr
    .filter((w) => w && typeof w === "object" && w.id && w.title)
    .map((w) => ({
      id: String(w.id),
      title: cleanLine(String(w.title), 200),
      ...(w.process ? { process: cleanLine(String(w.process), 80) } : {}),
      ...(typeof w.pid === "number" ? { pid: w.pid } : {}),
      bounds: {
        left: Number(w.bounds?.left) || 0,
        top: Number(w.bounds?.top) || 0,
        width: Number(w.bounds?.width) || 0,
        height: Number(w.bounds?.height) || 0,
      },
      minimized: w.minimized === true,
      active: w.active === true,
    }));
}

async function listWindowsDarwin(): Promise<WindowInfo[]> {
  const jxa = `
ObjC.import('CoreGraphics');
ObjC.import('Foundation');
const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID));
const out = [];
const count = list.count;
for (let i = 0; i < count; i++) {
  const w = ObjC.deepUnwrap(list.objectAtIndex(i));
  const layer = w.kCGWindowLayer || 0;
  if (layer !== 0) continue;
  const b = w.kCGWindowBounds || {};
  const title = String(w.kCGWindowName || w.kCGWindowOwnerName || '').trim();
  if (!title || !(b.Width > 0 && b.Height > 0)) continue;
  out.push({
    id: String(w.kCGWindowNumber),
    title,
    process: w.kCGWindowOwnerName ? String(w.kCGWindowOwnerName) : '',
    pid: w.kCGWindowOwnerPID || 0,
    minimized: false,
    active: out.length === 0,
    bounds: { left: Math.round(b.X || 0), top: Math.round(b.Y || 0), width: Math.round(b.Width || 0), height: Math.round(b.Height || 0) },
  });
}
JSON.stringify(out);
`;
  const res = await runCmd("osascript", ["-l", "JavaScript", "-e", jxa], { timeoutMs: 10_000 });
  if (res.code !== 0) throw new Error(cleanLine(res.stderr || "Could not list macOS windows", 300));
  const parsed = JSON.parse(res.stdout.toString("utf8").trim() || "[]");
  return Array.isArray(parsed) ? parsed : [];
}

async function listWindowsLinux(): Promise<WindowInfo[]> {
  try {
    const res = await runCmd("wmctrl", ["-l", "-G", "-p"], { timeoutMs: 8_000 });
    if (res.code === 0) {
      const out: WindowInfo[] = [];
      for (const line of res.stdout.toString("utf8").split(/\r?\n/)) {
        const m = /^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s+(.*)$/i.exec(line.trim());
        if (!m) continue;
        const w = Number(m[6]), h = Number(m[7]);
        if (w <= 0 || h <= 0) continue;
        out.push({
          id: m[1]!,
          pid: Number(m[3]),
          bounds: { left: Number(m[4]), top: Number(m[5]), width: w, height: h },
          title: cleanLine(m[8]!, 200),
          minimized: false,
          active: false,
        });
      }
      return out;
    }
  } catch {}
  throw new Error("Listing windows on Linux requires `wmctrl` to be installed (`apt install wmctrl` or equivalent).");
}

export async function listWindows(query?: string): Promise<WindowInfo[]> {
  let list: WindowInfo[];
  if (process.platform === "win32") list = await listWindowsWin32();
  else if (process.platform === "darwin") list = await listWindowsDarwin();
  else if (process.platform === "linux") list = await listWindowsLinux();
  else throw new Error(`Window listing is not supported on ${process.platform}`);

  if (!query?.trim()) return list;
  const q = query.trim().toLowerCase();
  return list.filter((w) => w.title.toLowerCase().includes(q) || (w.process?.toLowerCase().includes(q) ?? false));
}

/** Pick a window by exact id, exact title, or case-insensitive substring (preferring non-minimized, active, process/title match). */
export function matchWindow(windows: WindowInfo[], opts: { windowId?: string; title?: string }): WindowInfo {
  if (opts.windowId) {
    const rawId = opts.windowId.trim();
    const normNum = rawId.startsWith("0x") ? String(parseInt(rawId, 16)) : rawId;
    const hit = windows.find((w) => w.id.toLowerCase() === rawId.toLowerCase() || w.id === normNum);
    if (!hit) throw new Error(`No open window found with id "${opts.windowId}". Call media.windows to list open windows.`);
    return hit;
  }
  const q = opts.title?.trim().toLowerCase();
  if (!q) throw new Error("Provide either windowId or title to capture a window.");
  const visible = windows.filter((w) => !w.minimized);
  for (const pool of visible.length < windows.length ? [visible, windows] : [windows]) {
    const exact = pool.find((w) => w.title.toLowerCase() === q);
    if (exact) return exact;
    const activeHit = pool.find((w) => w.active && (w.title.toLowerCase().includes(q) || w.process?.toLowerCase() === q));
    if (activeHit) return activeHit;
    const sub = pool.find((w) => w.title.toLowerCase().includes(q) || w.process?.toLowerCase().includes(q));
    if (sub) return sub;
  }
  throw new Error(`No open window matching "${opts.title}". Call media.windows to inspect open titles.`);
}

// ---------------- image transform / resize / crop ----------------
async function transformWithWin32(
  srcPath: string,
  outPath: string,
  opts: { region?: Region; maxWidth?: number; format: ImageFormat },
): Promise<void> {
  const rx = opts.region?.x ?? 0;
  const ry = opts.region?.y ?? 0;
  const rw = opts.region?.width ?? 0;
  const rh = opts.region?.height ?? 0;
  const maxW = opts.maxWidth ?? 0;
  const isJpeg = opts.format === "jpeg";
  const ps = `
Add-Type -AssemblyName System.Drawing
$src = New-Object System.Drawing.Bitmap(${JSON.stringify(srcPath)})
try {
  $x = ${rx}; $y = ${ry}; $w = ${rw}; $h = ${rh}
  if ($w -gt 0 -and $h -gt 0) {
    $x = [Math]::Max(0, [Math]::Min($x, $src.Width - 1))
    $y = [Math]::Max(0, [Math]::Min($y, $src.Height - 1))
    $w = [Math]::Max(1, [Math]::Min($w, $src.Width - $x))
    $h = [Math]::Max(1, [Math]::Min($h, $src.Height - $y))
    $cropped = $src.Clone((New-Object System.Drawing.Rectangle($x, $y, $w, $h)), $src.PixelFormat)
    $src.Dispose()
    $src = $cropped
  }
  $maxW = ${maxW}
  if ($maxW -gt 0 -and $src.Width -gt $maxW) {
    $nh = [Math]::Max(1, [int][Math]::Round($src.Height * ($maxW / [double]$src.Width)))
    $scaled = New-Object System.Drawing.Bitmap($maxW, $nh)
    $g = [System.Drawing.Graphics]::FromImage($scaled)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($src, 0, 0, $maxW, $nh)
    $g.Dispose()
    $src.Dispose()
    $src = $scaled
  }
  if (${isJpeg ? "$true" : "$false"}) {
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]88)
    $src.Save(${JSON.stringify(outPath)}, $codec, $ep)
  } else {
    $src.Save(${JSON.stringify(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)
  }
} finally {
  $src.Dispose()
}
`;
  await runPowerShell(ps);
}

export async function transformImage(
  input: Buffer,
  inputExt: string,
  opts: { region?: Region; maxWidth?: number; format?: ImageFormat },
): Promise<{ buffer: Buffer; mime: string; ext: string; width?: number; height?: number }> {
  const format: ImageFormat = opts.format ?? (inputExt === "jpg" || inputExt === "jpeg" ? "jpeg" : "png");
  const mime = format === "jpeg" ? "image/jpeg" : "image/png";
  const ext = format === "jpeg" ? "jpg" : "png";
  const dims = imageDimensions(input);
  const needsCrop = Boolean(opts.region);
  const needsScale = Boolean(opts.maxWidth && (!dims.width || dims.width > opts.maxWidth));
  const needsConvert = (format === "jpeg" && inputExt !== "jpg" && inputExt !== "jpeg") || (format === "png" && inputExt !== "png");

  if (!needsCrop && !needsScale && !needsConvert) {
    return { buffer: input, mime, ext, ...dims };
  }

  return withTempDir(async (dir) => {
    const src = join(dir, `in.${inputExt}`);
    const out = join(dir, `out.${ext}`);
    writeFileSync(src, input);

    const filters: string[] = [];
    if (opts.region) {
      const { x, y, width, height } = opts.region;
      filters.push(`crop=w='min(${width},iw-${x})':h='min(${height},ih-${y})':x=${x}:y=${y}`);
    }
    if (opts.maxWidth) {
      filters.push(`scale='min(${opts.maxWidth},iw)':-1:flags=lanczos`);
    }

    try {
      await runFfmpeg([
        "-i", src,
        ...(filters.length ? ["-vf", filters.join(",")] : []),
        "-frames:v", "1",
        ...(format === "jpeg" ? ["-q:v", "3"] : []),
        out,
      ]);
    } catch (e) {
      if (process.platform === "win32") {
        await transformWithWin32(src, out, { region: opts.region, maxWidth: opts.maxWidth, format });
      } else {
        throw e;
      }
    }
    const buf = readFileSync(out);
    return { buffer: buf, mime, ext, ...imageDimensions(buf) };
  });
}

/** Shrink or re-encode an image so inline MCP inspection stays lightweight while remaining sharp. */
export async function prepareInspectImage(buf: Buffer, mime: string, maxWidth = 1400): Promise<{ data: string; mimeType: string }> {
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : "png";
  if ((mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/gif") && buf.length <= INSPECT_TARGET_MAX_BYTES) {
    const dims = imageDimensions(buf);
    if (!dims.width || dims.width <= maxWidth) {
      return { data: buf.toString("base64"), mimeType: mime };
    }
  }
  const format: ImageFormat = buf.length > INSPECT_TARGET_MAX_BYTES ? "jpeg" : ext === "jpg" ? "jpeg" : "png";
  const out = await transformImage(buf, ext === "webp" || ext === "gif" ? "png" : ext, { maxWidth, format });
  if (out.buffer.length > INSPECT_TARGET_MAX_BYTES && format === "png") {
    const jpg = await transformImage(out.buffer, "png", { maxWidth: Math.min(maxWidth, 1280), format: "jpeg" });
    return { data: jpg.buffer.toString("base64"), mimeType: jpg.mime };
  }
  return { data: out.buffer.toString("base64"), mimeType: out.mime };
}

// ---------------- screenshots ----------------
export async function captureScreen(opts: {
  display?: string;
  region?: Region;
  maxWidth?: number;
  format?: ImageFormat;
} = {}): Promise<{ buffer: Buffer; mime: string; ext: string; display?: DisplayInfo; width?: number; height?: number }> {
  const displays = await listDisplays();
  const picked = matchDisplay(displays, opts.display);
  const raw = await screenshot({ ...(picked ? { screen: picked.id } : {}), format: "png" });
  const img = await transformImage(Buffer.from(raw), "png", {
    region: opts.region,
    maxWidth: opts.maxWidth,
    format: opts.format ?? "png",
  });
  return { ...img, display: picked };
}

// ---------------- window capture ----------------
async function captureWindowWin32(hwndStr: string, outPath: string, opts: { maxWidth?: number; format: ImageFormat }): Promise<void> {
  const isJpeg = opts.format === "jpeg";
  const maxW = opts.maxWidth ?? 0;
  const ps = `
${PS_WIN_TYPE}
Add-Type -AssemblyName System.Drawing
$h = [IntPtr][Int64]${JSON.stringify(hwndStr)}
if (-not [DorokoWin]::IsWindow($h)) { throw "Window no longer exists." }
if ([DorokoWin]::IsIconic($h)) { throw "Window is minimized; restore it before capturing." }
$wr = New-Object DorokoWin+RECT
[void][DorokoWin]::GetWindowRect($h, [ref]$wr)
$w = $wr.Right - $wr.Left
$hgt = $wr.Bottom - $wr.Top
if ($w -le 0 -or $hgt -le 0) { throw "Window has zero size." }
$fb = [DorokoWin]::Bounds($h)
$bmp = New-Object System.Drawing.Bitmap($w, $hgt)
$g = [System.Drawing.Graphics]::FromImage($bmp)
try {
  $hdc = $g.GetHdc()
  try {
    $ok = [DorokoWin]::PrintWindow($h, $hdc, 2)
    if (-not $ok) { $ok = [DorokoWin]::PrintWindow($h, $hdc, 0) }
  } finally {
    $g.ReleaseHdc($hdc)
  }
  if (-not $ok) {
    $g.CopyFromScreen($wr.Left, $wr.Top, 0, 0, (New-Object System.Drawing.Size($w, $hgt)))
  }
  $cx = [Math]::Max(0, $fb.Left - $wr.Left)
  $cy = [Math]::Max(0, $fb.Top - $wr.Top)
  $cw = [Math]::Min($w - $cx, $fb.Right - $fb.Left)
  $ch = [Math]::Min($hgt - $cy, $fb.Bottom - $fb.Top)
  if ($cw -gt 0 -and $ch -gt 0 -and ($cx -gt 0 -or $cy -gt 0 -or $cw -lt $w -or $ch -lt $hgt)) {
    $cropped = $bmp.Clone((New-Object System.Drawing.Rectangle($cx, $cy, $cw, $ch)), $bmp.PixelFormat)
    $bmp.Dispose()
    $bmp = $cropped
  }
  $maxW = ${maxW}
  if ($maxW -gt 0 -and $bmp.Width -gt $maxW) {
    $nh = [Math]::Max(1, [int][Math]::Round($bmp.Height * ($maxW / [double]$bmp.Width)))
    $scaled = New-Object System.Drawing.Bitmap($maxW, $nh)
    $sg = [System.Drawing.Graphics]::FromImage($scaled)
    $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $sg.DrawImage($bmp, 0, 0, $maxW, $nh)
    $sg.Dispose()
    $bmp.Dispose()
    $bmp = $scaled
  }
  if (${isJpeg ? "$true" : "$false"}) {
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]88)
    $bmp.Save(${JSON.stringify(outPath)}, $codec, $ep)
  } else {
    $bmp.Save(${JSON.stringify(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)
  }
} finally {
  $g.Dispose()
  $bmp.Dispose()
}
`;
  await runPowerShell(ps);
}

export async function captureWindow(opts: {
  windowId?: string;
  title?: string;
  maxWidth?: number;
  format?: ImageFormat;
}): Promise<{ buffer: Buffer; mime: string; ext: string; window: WindowInfo; width?: number; height?: number }> {
  const windows = await listWindows();
  const win = matchWindow(windows, opts);
  if (win.minimized) throw new Error(`Window "${win.title}" is minimized. Restore it before capturing.`);
  const format: ImageFormat = opts.format ?? "png";
  const ext = format === "jpeg" ? "jpg" : "png";
  const mime = format === "jpeg" ? "image/jpeg" : "image/png";

  if (process.platform === "win32") {
    const buffer = await withTempDir(async (dir) => {
      const out = join(dir, `win.${ext}`);
      await captureWindowWin32(win.id, out, { maxWidth: opts.maxWidth, format });
      return readFileSync(out);
    });
    return { buffer, mime, ext, window: win, ...imageDimensions(buffer) };
  }

  if (process.platform === "darwin") {
    const raw = await withTempDir(async (dir) => {
      const out = join(dir, "win.png");
      const res = await runCmd("screencapture", ["-x", "-l", win.id, out], { timeoutMs: 10_000 });
      if (res.code !== 0) throw new Error(cleanLine(res.stderr || "screencapture failed", 300));
      return readFileSync(out);
    });
    const img = await transformImage(raw, "png", { maxWidth: opts.maxWidth, format });
    return { ...img, window: win };
  }

  if (process.platform === "linux") {
    try {
      const raw = await withTempDir(async (dir) => {
        const out = join(dir, "win.png");
        const res = await runCmd("import", ["-window", win.id, out], { timeoutMs: 10_000 });
        if (res.code !== 0) throw new Error(cleanLine(res.stderr || "import failed", 200));
        return readFileSync(out);
      });
      const img = await transformImage(raw, "png", { maxWidth: opts.maxWidth, format });
      return { ...img, window: win };
    } catch {
      const display = process.env.DISPLAY;
      if (!display) throw new Error("Window capture on Linux needs ImageMagick `import` or an X11 DISPLAY.");
      const raw = await withTempDir(async (dir) => {
        const out = join(dir, "win.png");
        await runFfmpeg([
          "-f", "x11grab", "-video_size", `${win.bounds.width}x${win.bounds.height}`,
          "-i", `${display}+${win.bounds.left},${win.bounds.top}`,
          "-frames:v", "1", out,
        ]);
        return readFileSync(out);
      });
      const img = await transformImage(raw, "png", { maxWidth: opts.maxWidth, format });
      return { ...img, window: win };
    }
  }

  throw new Error(`Window capture is not supported on ${process.platform}`);
}

// ---------------- video recording ----------------
export type VideoRecordOpts = {
  target: "screen" | "window";
  display?: string;
  windowId?: string;
  title?: string;
  duration?: number;
  fps?: number;
  maxWidth?: number;
  format?: VideoFormat;
};

export type RecordedVideo = {
  buffer: Buffer;
  mime: string;
  ext: VideoFormat;
  durationMs: number;
  window?: WindowInfo;
};

async function videoInputArgs(opts: VideoRecordOpts): Promise<{ args: string[]; window?: WindowInfo }> {
  const fps = Math.max(5, Math.min(30, opts.fps ?? DEFAULT_FPS));
  if (opts.target === "window") {
    const win = matchWindow(await listWindows(), { windowId: opts.windowId, title: opts.title });
    if (win.minimized) throw new Error(`Window "${win.title}" is minimized; restore it before recording.`);
    const b = win.bounds;
    const w = Math.max(64, Math.min(MAX_DIMENSION, b.width & ~1 || 64));
    const h = Math.max(64, Math.min(MAX_DIMENSION, b.height & ~1 || 64));

    if (process.platform === "win32") {
      // Capture screen rectangle tracking the window's bounds (avoids gdigrab title ambiguity across apps/DPI)
      return {
        args: ["-f", "gdigrab", "-framerate", String(fps), "-draw_mouse", "1", "-offset_x", String(b.left), "-offset_y", String(b.top), "-video_size", `${w}x${h}`, "-i", "desktop"],
        window: win,
      };
    }
    if (process.platform === "linux") {
      const disp = process.env.DISPLAY;
      if (!disp) throw new Error("Video recording on Linux needs an active X11 DISPLAY.");
      return {
        args: ["-f", "x11grab", "-framerate", String(fps), "-draw_mouse", "1", "-video_size", `${w}x${h}`, "-i", `${disp}+${b.left},${b.top}`],
        window: win,
      };
    }
    if (process.platform === "darwin") {
      const displays = await listDisplays();
      const d = displays.find((x) => x.primary) ?? displays[0];
      const idx = d?.index ?? 0;
      return { args: ["-f", "avfoundation", "-framerate", String(fps), "-capture_cursor", "1", "-i", `Capture screen ${idx}:none`], window: win };
    }
    throw new Error(`Window recording is not supported on ${process.platform}`);
  }

  const displays = await listDisplays();
  const d = matchDisplay(displays, opts.display);
  if (process.platform === "darwin") {
    const idx = d?.index ?? 0;
    return { args: ["-f", "avfoundation", "-framerate", String(fps), "-capture_cursor", "1", "-i", `Capture screen ${idx}:none`] };
  }
  const w = d?.width && d.width >= 320 ? Math.min(MAX_DIMENSION, d.width & ~1) : undefined;
  const h = d?.height && d.height >= 200 ? Math.min(MAX_DIMENSION, d.height & ~1) : undefined;
  if (process.platform === "win32") {
    return {
      args: [
        "-f", "gdigrab", "-framerate", String(fps), "-draw_mouse", "1",
        ...(w && h ? ["-offset_x", String(d!.left), "-offset_y", String(d!.top), "-video_size", `${w}x${h}`] : []),
        "-i", "desktop",
      ],
    };
  }
  if (process.platform === "linux") {
    const disp = process.env.DISPLAY;
    if (!disp) throw new Error("Video recording on Linux needs an active X11 DISPLAY.");
    return {
      args: [
        "-f", "x11grab", "-framerate", String(fps), "-draw_mouse", "1",
        ...(w && h ? ["-video_size", `${w}x${h}`, "-i", `${disp}+${d!.offsetX},${d!.offsetY}`] : ["-i", disp]),
      ],
    };
  }
  throw new Error(`Video recording is not supported on ${process.platform}`);
}

function encodeArgs(format: VideoFormat, maxWidth: number, win?: WindowInfo): string[] {
  const filters: string[] = [];
  if (process.platform === "darwin" && win) {
    const b = win.bounds;
    const cw = Math.max(2, b.width & ~1), ch = Math.max(2, b.height & ~1);
    filters.push(`crop=${cw}:${ch}:${Math.max(0, b.left)}:${Math.max(0, b.top)}`);
  }
  filters.push(`scale=w='trunc(min(${maxWidth},iw)/2)*2':h='trunc(min(${maxWidth},ih)/2)*2':force_original_aspect_ratio=decrease:force_divisible_by=2`);

  if (format === "webm") {
    return [
      "-an", "-vf", filters.join(","),
      "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "6", "-b:v", "1500k", "-pix_fmt", "yuv420p",
    ];
  }
  return [
    "-an", "-vf", filters.join(","),
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "26",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart",
  ];
}

export async function recordVideo(opts: VideoRecordOpts): Promise<RecordedVideo> {
  const seconds = Math.max(1, Math.min(30, opts.duration ?? 5));
  const format: VideoFormat = opts.format ?? "mp4";
  const maxWidth = opts.maxWidth ?? DEFAULT_MAX_WIDTH;
  const { args: inArgs, window } = await videoInputArgs(opts);
  const startedAt = Date.now();

  return withTempDir(async (dir) => {
    const out = join(dir, `rec.${format}`);
    await runFfmpeg([
      "-nostdin",
      ...inArgs,
      "-t", String(seconds),
      ...encodeArgs(format, maxWidth, window),
      out,
    ], (seconds + 25) * 1000);
    const buffer = readFileSync(out);
    if (buffer.length > CAPTURE_MAX_BYTES) {
      throw new Error(`Recorded video (${Math.round(buffer.length / (1024 * 1024))} MB) exceeds the 20 MB limit; use a shorter duration, lower fps, or smaller maxWidth.`);
    }
    return {
      buffer,
      mime: format === "webm" ? "video/webm" : "video/mp4",
      ext: format,
      durationMs: Date.now() - startedAt,
      ...(window ? { window } : {}),
    };
  });
}

export type ActiveRecording = {
  target: "screen" | "window";
  format: VideoFormat;
  startedAt: number;
  window?: WindowInfo;
  stop: () => Promise<RecordedVideo>;
  abort: () => void;
};

export async function startRecording(opts: VideoRecordOpts & { maxSeconds?: number }): Promise<ActiveRecording> {
  const format: VideoFormat = opts.format ?? "mp4";
  const maxWidth = opts.maxWidth ?? DEFAULT_MAX_WIDTH;
  const maxSeconds = Math.max(2, Math.min(60, opts.maxSeconds ?? 60));
  const { args: inArgs, window } = await videoInputArgs(opts);
  const dir = mkdtempSync(join(tmpdir(), "doroko-rec-"));
  const out = join(dir, `rec.${format}`);
  const startedAt = Date.now();

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      ffmpegBin(),
      ["-hide_banner", "-loglevel", "error", "-y", ...inArgs, "-t", String(maxSeconds), ...encodeArgs(format, maxWidth, window), out],
      { stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
    );
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }

  let stderr = "";
  let cleaned = false;
  let finishing: Promise<RecordedVideo> | null = null;
  child.stderr?.on("data", (d: Buffer) => { stderr = (stderr + d.toString("utf8")).slice(-2000); });

  const done = new Promise<number>((resolve, reject) => {
    child.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      reject(code === "ENOENT"
        ? new Error(`FFmpeg was not found (${ffmpegBin()}). Install FFmpeg on the device, add it to PATH, or set DOROKO_FFMPEG_PATH.`)
        : err);
    });
    child.once("close", (code) => resolve(code ?? -1));
  });

  const cleanupDir = () => {
    if (cleaned) return;
    cleaned = true;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };

  // Give FFmpeg ~350ms to fail immediately if input is invalid before reporting "recording started"
  try {
    await Promise.race([
      done.then((code) => { if (code !== 0) throw new Error(`Recording failed to start${stderr ? `: ${cleanLine(stderr, 400)}` : ""}`); }),
      new Promise<void>((r) => setTimeout(r, 350)),
    ]);
  } catch (e) {
    cleanupDir();
    throw e;
  }

  return {
    target: opts.target,
    format,
    startedAt,
    ...(window ? { window } : {}),
    abort: () => {
      try { child.kill(); } catch {}
      setTimeout(cleanupDir, 500);
    },
    stop: () => {
      if (finishing) return finishing;
      finishing = (async () => {
        try {
          if (child.exitCode === null) {
            try { child.stdin?.write("q\n"); child.stdin?.end(); } catch {}
          }
          const code = await Promise.race([
            done,
            new Promise<number>((_, reject) => setTimeout(() => {
              try { child.kill(); } catch {}
              reject(new Error("Timed out finalizing recorded video"));
            }, 10_000)),
          ]);
          if (code !== 0 && !existsSync(out)) {
            throw new Error(`Recording stopped with error (exit ${code})${stderr ? `: ${cleanLine(stderr, 400)}` : ""}`);
          }
          const buffer = readFileSync(out);
          if (!buffer.length) throw new Error("Recorded video is empty");
          if (buffer.length > CAPTURE_MAX_BYTES) {
            throw new Error(`Recorded video (${Math.round(buffer.length / (1024 * 1024))} MB) exceeds the 20 MB limit.`);
          }
          return {
            buffer,
            mime: format === "webm" ? "video/webm" : "video/mp4",
            ext: format,
            durationMs: Date.now() - startedAt,
            ...(window ? { window } : {}),
          };
        } finally {
          cleanupDir();
        }
      })();
      return finishing;
    },
  };
}
