import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./paths.ts";
import type { Logger } from "./log.ts";

/**
 * The "someone is watching this screen" indicator, shown ON the shared screen for as long as a remote desktop session runs.
 * It is deliberately not switchable from the dashboard. On Windows it is a small always-on-top pill (never takes focus, clicks pass
 * through it); the person watching sees it in the video too. Elsewhere a desktop notification marks the start and the end.
 */
export type Indicator = { stop: () => void };
type Area = { left: number; top: number; width: number; height: number };

// A borderless, topmost, click-through, no-focus window with a blinking red dot. It ends itself when the daemon process is gone.
const WINDOWS_SCRIPT = String.raw`
param([int]$Parent, [int]$X, [int]$Y, [int]$W)
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System; using System.Drawing; using System.Windows.Forms;
public class DorokoPill : Form {
  public bool On = true;
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000 | 0x80 | 0x20 | 0x8; return p; } }
  protected override void OnPaint(PaintEventArgs e) {
    e.Graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
    using (var b = new SolidBrush(On ? Color.FromArgb(255, 59, 48) : Color.FromArgb(120, 30, 26))) e.Graphics.FillEllipse(b, 12, 9, 12, 12);
    using (var f = new Font("Segoe UI", 9.5f, FontStyle.Bold)) using (var t = new SolidBrush(Color.White)) e.Graphics.DrawString("Remote desktop active", f, t, 30, 6);
  }
}
'@
$f = New-Object DorokoPill
$f.FormBorderStyle = 'None'; $f.ShowInTaskbar = $false; $f.TopMost = $true; $f.StartPosition = 'Manual'
$f.BackColor = [Drawing.Color]::FromArgb(28, 28, 32); $f.Size = New-Object Drawing.Size(196, 30); $f.Opacity = 0.94
$f.Location = New-Object Drawing.Point(($X + [int](($W - 196) / 2)), ($Y + 6))
$blink = New-Object Windows.Forms.Timer; $blink.Interval = 700
$blink.Add_Tick({ $f.On = -not $f.On; $f.Invalidate() })
$watch = New-Object Windows.Forms.Timer; $watch.Interval = 2000
$watch.Add_Tick({ if (-not (Get-Process -Id $Parent -ErrorAction SilentlyContinue)) { $f.Close() } else { $f.TopMost = $true } })
$blink.Start(); $watch.Start()
[Windows.Forms.Application]::Run($f)
`;

function notify(text: string) {
  try {
    if (process.platform === "darwin") spawn("osascript", ["-e", `display notification "${text}" with title "Doroko"`], { stdio: "ignore" }).unref();
    else if (process.platform === "linux") spawn("notify-send", ["-u", "critical", "Doroko", text], { stdio: "ignore" }).on("error", () => {}).unref();
  } catch { /* no notifier: the log line remains */ }
}

export function showIndicator(area: Area, logger: Logger): Indicator {
  if (process.platform !== "win32") {
    notify("Remote desktop started: someone is viewing this screen.");
    return { stop: () => notify("Remote desktop ended.") };
  }
  let child: ChildProcess | undefined;
  try {
    // The script lives in the daemon's private data folder (written only when it changed) and is run by file: nothing is passed on the command line but numbers.
    const file = join(configDir(), "desktop-indicator.ps1");
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    let have = ""; try { have = readFileSync(file, "utf8"); } catch {}
    if (have !== WINDOWS_SCRIPT) writeFileSync(file, WINDOWS_SCRIPT, { mode: 0o600 });
    child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", file,
      "-Parent", String(process.pid), "-X", String(Math.round(area.left)), "-Y", String(Math.round(area.top)), "-W", String(Math.round(area.width))],
      { stdio: "ignore", windowsHide: true });
    child.on("error", (e) => logger.warn(`remote desktop indicator could not start: ${e.message}`));
  } catch (e) { logger.warn(`remote desktop indicator could not start: ${e instanceof Error ? e.message : e}`); }
  return { stop: () => { try { child?.kill(); } catch {} } };
}

/** For tests and `doroko doctor`: can this system show the on-screen indicator? */
export const indicatorAvailable = () => process.platform === "win32" ? spawnSync("where", ["powershell.exe"], { stdio: "ignore" }).status === 0 : false;
