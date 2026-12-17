import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import type { Logger } from "./log.ts";
import { ownerPolicy, terminalPolicy } from "./policy.ts";
import type { TerminalDeviceMsg, TerminalServerMsg } from "../shared/protocol.ts";

type Shell = { id: string; label: string; exe: string; args: string[] };
type Running = { id: string; proc: Bun.Subprocess; terminal: Bun.Terminal };

const SESSION_ID = /^[A-Za-z0-9_-]{16,32}$/;
const MAX_SESSIONS = 3;
const CHUNK_BYTES = 12 * 1024;
const OUTPUT_FLUSH_MS = 4; // coalesce ConPTY/PTY bursts of tiny writes into a few frames; short enough not to delay echo
const sessions = new Map<string, Running>();

function detectedShells(): Shell[] {
  const windows = platform() === "win32";
  const candidates: [string, string, string, string[]][] = windows ? [
    ["pwsh", "PowerShell 7", "pwsh.exe", ["-NoLogo", "-NoProfile", "-NoExit"]],
    ["powershell", "Windows PowerShell", "powershell.exe", ["-NoLogo", "-NoProfile", "-NoExit"]],
    ["cmd", "Command Prompt", "cmd.exe", ["/Q", "/D"]],
    ["bash", "Bash", "bash.exe", ["--login"]],
  ] : [
    ["zsh", "Zsh", "zsh", ["-l"]],
    ["bash", "Bash", "bash", ["--login"]],
    ["fish", "Fish", "fish", ["--login"]],
    ["sh", "POSIX shell", "sh", ["-i"]],
  ];
  const found: Shell[] = [];
  for (const [id, label, command, args] of candidates) {
    const path = Bun.which(command) ?? (windows && id === "cmd" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") : null);
    if (path && (Bun.which(command) || existsSync(path))) found.push({ id, label, exe: path, args });
  }
  return found;
}

export function listShells() {
  if (!terminalPolicy().enabled) throw new Error("The remote shell is turned off on this device. Turn it on there with: doroko terminal on");
  return detectedShells().map(({ id, label }) => ({ id, label }));
}

function emit(send: (message: TerminalDeviceMsg) => void, message: TerminalDeviceMsg) {
  try { send(message); } catch {}
}

function fail(send: (message: TerminalDeviceMsg) => void, id: string, message: string) {
  emit(send, { t: "terminal", session: id, event: "error", message: message.slice(0, 500) });
}

function close(id: string) {
  const active = sessions.get(id);
  if (!active) return;
  sessions.delete(id);
  try { active.proc.kill(); } catch {}
  try { active.terminal.close(); } catch {}
}

function openSession(logger: Logger, msg: Extract<TerminalServerMsg, { action: "open" }>, send: (message: TerminalDeviceMsg) => void) {
  if (!terminalPolicy().enabled) return fail(send, msg.session, "The remote shell is turned off on this device. Turn it on there with: doroko terminal on");
  if (ownerPolicy().readOnly) return fail(send, msg.session, "Dashboard shell access is disabled while this device is read-only.");
  if (sessions.has(msg.session)) return fail(send, msg.session, "That terminal session already exists.");
  if (sessions.size >= MAX_SESSIONS) return fail(send, msg.session, "This device already has the maximum number of remote shells open.");
  const shell = detectedShells().find((item) => item.id === msg.shell);
  if (!shell) return fail(send, msg.session, "That shell is no longer available on this device. Refresh the shell list.");

  const pending: Uint8Array[] = [];
  let ready = false;
  let out: Uint8Array[] = [];
  let outBytes = 0;
  let outTimer: ReturnType<typeof setTimeout> | undefined;
  const flushOutput = () => {
    clearTimeout(outTimer); outTimer = undefined;
    if (!outBytes) return;
    const joined = Buffer.concat(out, outBytes);
    out = []; outBytes = 0;
    for (let at = 0; at < joined.length; at += CHUNK_BYTES)
      emit(send, { t: "terminal", session: msg.session, event: "data", data: joined.subarray(at, Math.min(joined.length, at + CHUNK_BYTES)).toString("base64") });
  };
  let active: Running | undefined;
  try {
    const env: Record<string, string | undefined> = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
    delete env.DOROKO_TOKEN;
    delete env.DOROKO_ENROLL_TOKEN;
    const proc = Bun.spawn([shell.exe, ...shell.args], {
      cwd: homedir(),
      env,
      windowsHide: true,
      terminal: {
        cols: msg.cols,
        rows: msg.rows,
        name: "xterm-256color",
        data: (_terminal, bytes) => {
          if (!ready) { pending.push(new Uint8Array(bytes)); return; }
          out.push(new Uint8Array(bytes)); outBytes += bytes.length;
          if (outBytes >= CHUNK_BYTES) flushOutput();
          else outTimer ??= setTimeout(flushOutput, OUTPUT_FLUSH_MS);
        },
      },
    });
    if (!proc.terminal) { proc.kill(); return fail(send, msg.session, "This daemon runtime does not support interactive terminals. Update the device daemon and try again."); }
    active = { id: msg.session, proc, terminal: proc.terminal };
    sessions.set(msg.session, active);
    active.terminal.resize(msg.cols, msg.rows);
    emit(send, { t: "terminal", session: msg.session, event: "ready", shell: shell.id });
    ready = true;
    for (const bytes of pending) {
      for (let at = 0; at < bytes.length; at += CHUNK_BYTES) {
        const chunk = bytes.subarray(at, Math.min(bytes.length, at + CHUNK_BYTES));
        emit(send, { t: "terminal", session: msg.session, event: "data", data: Buffer.from(chunk).toString("base64") });
      }
    }
    void proc.exited.then((code) => {
      if (sessions.get(msg.session) !== active) return;
      flushOutput();
      sessions.delete(msg.session);
      try { active!.terminal.close(); } catch {}
      emit(send, { t: "terminal", session: msg.session, event: "exit", code });
      logger.info(`remote shell ${shell.id} exited (${code})`);
    });
    logger.info(`remote shell opened (${shell.id})`); // Shell input and output are never written to logs.
  } catch (error) {
    if (active) sessions.delete(msg.session);
    fail(send, msg.session, error instanceof Error ? error.message : "Could not start this shell.");
  }
}

export function handleMessage(logger: Logger, msg: TerminalServerMsg, send: (message: TerminalDeviceMsg) => void) {
  if (!SESSION_ID.test(msg.session)) return;
  if (msg.action === "open") return openSession(logger, msg, send);
  const active = sessions.get(msg.session);
  if (!active) return;
  if (msg.action === "close") return close(msg.session);
  if (!terminalPolicy().enabled) { close(msg.session); return; } // switched off while open
  if (msg.action === "resize") {
    try { active.terminal.resize(msg.cols, msg.rows); } catch { close(msg.session); }
    return;
  }
  if (msg.action === "input") {
    if (ownerPolicy().readOnly) { close(msg.session); return; }
    try { active.terminal.write(msg.data); } catch { close(msg.session); }
  }
  if (msg.action === "input-batch") {
    if (ownerPolicy().readOnly) { close(msg.session); return; }
    try {
      for (const chunk of msg.chunks) {
        active.terminal.write(chunk.encoding === "binary" ? Buffer.from(chunk.data, "base64") : chunk.data);
      }
    } catch { close(msg.session); }
  }
}

export function closeAll() {
  for (const id of sessions.keys()) close(id);
}
