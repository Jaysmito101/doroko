import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { Logger } from "./log.ts";
import type { DesktopInput } from "../shared/protocol.ts";

/**
 * Mouse and keyboard injection for remote desktop control (Windows). One PowerShell process per session compiles a small
 * SendInput wrapper once and then reads one command per line from stdin. Only numbers built here reach it: the browser's
 * input is parsed and validated first (parseDesktopInput), key names are mapped through the fixed table below, and text is
 * passed as hex UTF-16 code units, so nothing from the dashboard is ever interpreted by PowerShell.
 */
export type InputTarget = { width: number; height: number; left: number; top: number };
export type InputSink = { send: (input: DesktopInput) => void; close: () => void };

export const inputSupported = () => process.platform === "win32";

const HELPER = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DorokoInput {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  public static void Init() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {} }
  static void Send(INPUT input) { SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT))); }
  static INPUT Mouse(uint flags, int data) { INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = unchecked((uint)data); return i; }
  static INPUT Key(ushort vk, ushort scan, uint flags) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i; }
  public static void Run(string line) {
    string[] p = line.Split(' ');
    switch (p[0]) {
      case "m": SetCursorPos(int.Parse(p[1]), int.Parse(p[2])); break;
      case "b": {
        int b = int.Parse(p[1]); bool down = p[2] == "1";
        uint f = b == 0 ? (down ? 0x0002u : 0x0004u) : b == 1 ? (down ? 0x0020u : 0x0040u) : (down ? 0x0008u : 0x0010u);
        Send(Mouse(f, 0)); break;
      }
      case "w": { int dx = int.Parse(p[1]), dy = int.Parse(p[2]); if (dy != 0) Send(Mouse(0x0800, dy)); if (dx != 0) Send(Mouse(0x1000, dx)); break; }
      case "k": {
        ushort vk = ushort.Parse(p[1]); bool down = p[2] == "1"; bool ext = p[3] == "1";
        Send(Key(vk, (ushort)MapVirtualKey(vk, 0), (down ? 0u : 0x0002u) | (ext ? 0x0001u : 0u))); break;
      }
      case "u": for (int j = 1; j < p.Length; j++) { ushort c = Convert.ToUInt16(p[j], 16); Send(Key(0, c, 0x0004)); Send(Key(0, c, 0x0006)); } break;
    }
  }
}
'@
[DorokoInput]::Init()
while ($true) { $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }; try { [DorokoInput]::Run($line) } catch {} }
`;

/** KeyboardEvent.code -> [Windows virtual-key, extended-key flag]. Anything not listed is ignored. */
const KEYS: Record<string, [number, 0 | 1]> = {
  Enter: [0x0d, 0], Escape: [0x1b, 0], Backspace: [0x08, 0], Tab: [0x09, 0], Space: [0x20, 0], CapsLock: [0x14, 0],
  Minus: [0xbd, 0], Equal: [0xbb, 0], BracketLeft: [0xdb, 0], BracketRight: [0xdd, 0], Backslash: [0xdc, 0], IntlBackslash: [0xe2, 0],
  Semicolon: [0xba, 0], Quote: [0xde, 0], Backquote: [0xc0, 0], Comma: [0xbc, 0], Period: [0xbe, 0], Slash: [0xbf, 0],
  ShiftLeft: [0xa0, 0], ShiftRight: [0xa1, 0], ControlLeft: [0xa2, 0], ControlRight: [0xa3, 1], AltLeft: [0xa4, 0], AltRight: [0xa5, 1],
  MetaLeft: [0x5b, 1], MetaRight: [0x5c, 1], ContextMenu: [0x5d, 1],
  PrintScreen: [0x2c, 1], ScrollLock: [0x91, 0], Pause: [0x13, 0], Insert: [0x2d, 1], Delete: [0x2e, 1], Home: [0x24, 1], End: [0x23, 1],
  PageUp: [0x21, 1], PageDown: [0x22, 1], ArrowUp: [0x26, 1], ArrowDown: [0x28, 1], ArrowLeft: [0x25, 1], ArrowRight: [0x27, 1],
  NumLock: [0x90, 1], NumpadMultiply: [0x6a, 0], NumpadAdd: [0x6b, 0], NumpadSubtract: [0x6d, 0], NumpadDecimal: [0x6e, 0],
  NumpadDivide: [0x6f, 1], NumpadEnter: [0x0d, 1],
};
for (let i = 0; i < 26; i++) KEYS["Key" + String.fromCharCode(65 + i)] = [0x41 + i, 0];
for (let i = 0; i < 10; i++) { KEYS["Digit" + i] = [0x30 + i, 0]; KEYS["Numpad" + i] = [0x60 + i, 0]; }
for (let i = 1; i <= 24; i++) KEYS["F" + i] = [0x6f + i, 0];
export const knownKey = (code: string) => Object.hasOwn(KEYS, code);

export function startInput(target: InputTarget, logger: Logger): InputSink {
  let child: ChildProcessByStdio<Writable, null, Readable> | null = spawn("powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(HELPER, "utf16le").toString("base64")],
    { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-600); });
  child.once("error", (error) => { logger.warn(`remote control helper failed to start: ${error.message}`); child = null; });
  child.once("exit", (code) => {
    if (child && code) logger.warn(`remote control helper stopped (exit ${code}): ${stderr.replace(/\s+/g, " ").trim().slice(-300)}`);
    child = null;
  });
  child.stdin.on("error", () => {});

  const keysDown = new Set<string>();
  const buttonsDown = new Set<number>();
  const write = (line: string) => { if (child?.stdin.writable) child.stdin.write(line + "\n"); };
  const key = (code: string, down: boolean) => {
    const entry = KEYS[code];
    if (!entry) return;
    if (down) keysDown.add(code); else keysDown.delete(code);
    write(`k ${entry[0]} ${down ? 1 : 0} ${entry[1]}`);
  };
  const releaseAll = () => {
    for (const code of [...keysDown]) key(code, false);
    for (const b of [...buttonsDown]) { buttonsDown.delete(b); write(`b ${b} 0`); }
  };
  const px = (value: number, size: number, origin: number) => Math.round(origin + Math.min(1, Math.max(0, value)) * Math.max(0, size - 1));

  return {
    send(input) {
      switch (input.t) {
        case "move": write(`m ${px(input.x, target.width, target.left)} ${px(input.y, target.height, target.top)}`); break;
        case "button":
          if (input.down) buttonsDown.add(input.b); else buttonsDown.delete(input.b);
          write(`b ${input.b} ${input.down ? 1 : 0}`); break;
        // Browsers report wheel down as positive; Windows wants wheel-forward (up) positive.
        case "wheel": write(`w ${input.dx} ${-input.dy}`); break;
        case "key": key(input.code, input.down); break;
        case "text":
          for (const part of input.text.split(/([\n\t])/)) {
            if (part === "\n" || part === "\t") { const code = part === "\n" ? "Enter" : "Tab"; key(code, true); key(code, false); continue; }
            const units: string[] = [];
            for (let i = 0; i < part.length; i++) units.push(part.charCodeAt(i).toString(16));
            for (let i = 0; i < units.length; i += 32) write("u " + units.slice(i, i + 32).join(" "));
          }
          break;
        case "release": releaseAll(); break;
      }
    },
    close() {
      releaseAll();
      const proc = child;
      child = null;
      if (!proc) return;
      try { proc.stdin.end(); } catch {}
      setTimeout(() => { if (proc.exitCode === null) try { proc.kill(); } catch {} }, 1500).unref?.();
    },
  };
}
