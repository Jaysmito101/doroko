import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import type { Logger } from "./log.ts";
import { ownerPolicy, terminalPolicy } from "./policy.ts";
import { acceptKeyExchange, type PqSession } from "../shared/pqc.ts";
import { validTerminalInputBatch, type TerminalDeviceMsg, type TerminalServerMsg } from "../shared/protocol.ts";
import { SHELL_ID as BROWSER, handleBrowserMessage, isBrowserSession, openBrowser } from "./browser.ts";
import { authFor } from "./dashauth.ts";

type Shell = { id: string; label: string; exe: string; args: string[] };
type Running = { id: string; proc: Bun.Subprocess; terminal: Bun.Terminal; e2e?: PqSession; tx: Promise<void>; rx: Promise<void>; send: (m: TerminalDeviceMsg) => void };

const SESSION_ID = /^[A-Za-z0-9_-]{16,32}$/;
const MAX_SESSIONS = 3;
const CHUNK_BYTES = 12 * 1024;
const OUTPUT_FLUSH_MS = 4; // coalesce ConPTY/PTY bursts of tiny writes into a few frames; short enough not to delay echo
const sessions = new Map<string, Running>();
const opening = new Set<string>();

export const shellsAvailable = () => detectedShells();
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

function emitChunk(active: Running, base64: string) {
  const pq = active.e2e;
  if (!pq) { emit(active.send, { t: "terminal", session: active.id, event: "data", data: base64 }); return; }
  const run = async () => {
    if (sessions.get(active.id) !== active) return;
    try {
      const env = await pq.encrypt("s", { data: base64 });
      if (sessions.get(active.id) === active) emit(active.send, { t: "terminal", session: active.id, event: "e2e", ...env });
    } catch { close(active.id); }
  };
  active.tx = active.tx.then(run, run);
}

async function openSession(logger: Logger, msg: Extract<TerminalServerMsg, { action: "open" }>, send: (message: TerminalDeviceMsg) => void) {
  if (msg.shell === BROWSER) return openBrowser(logger, msg, send); // not a shell: the remote browser (its own switch, its own checks)
  if (!terminalPolicy().enabled) return fail(send, msg.session, "The remote shell is turned off on this device. Turn it on there with: doroko terminal on");
  if (ownerPolicy().readOnly) return fail(send, msg.session, "Dashboard shell access is disabled while this device is read-only.");
  if (sessions.has(msg.session) || opening.has(msg.session)) return fail(send, msg.session, "That terminal session already exists.");
  if (sessions.size + opening.size >= MAX_SESSIONS) return fail(send, msg.session, "This device already has the maximum number of remote shells open.");
  const shell = detectedShells().find((item) => item.id === msg.shell);
  if (!shell) return fail(send, msg.session, "That shell is no longer available on this device. Refresh the shell list.");

  opening.add(msg.session);
  let e2e: PqSession | undefined;
  let answer: Awaited<ReturnType<typeof acceptKeyExchange>>["answer"] | undefined;
  try {
    if (msg.e2e) {
      const kx = await acceptKeyExchange(msg.e2e);
      e2e = kx.session;
      answer = kx.answer;
    }
  } catch (error) {
    opening.delete(msg.session);
    return fail(send, msg.session, error instanceof Error ? error.message : "Could not establish E2E shell session.");
  }

  const pending: Uint8Array[] = [];
  let ready = false;
  let out: Uint8Array[] = [];
  let outBytes = 0;
  let outTimer: ReturnType<typeof setTimeout> | undefined;
  let active: Running | undefined;
  const flushOutput = () => {
    clearTimeout(outTimer); outTimer = undefined;
    if (!outBytes || !active) return;
    const joined = Buffer.concat(out, outBytes);
    out = []; outBytes = 0;
    for (let at = 0; at < joined.length; at += CHUNK_BYTES)
      emitChunk(active, joined.subarray(at, Math.min(joined.length, at + CHUNK_BYTES)).toString("base64"));
  };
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
    active = { id: msg.session, proc, terminal: proc.terminal, e2e, tx: Promise.resolve(), rx: Promise.resolve(), send };
    sessions.set(msg.session, active);
    opening.delete(msg.session);
    active.terminal.resize(msg.cols, msg.rows);
    const auth = answer && msg.e2e ? authFor("terminal", msg.session, msg.e2e, answer) : undefined;
    emit(send, { t: "terminal", session: msg.session, event: "ready", shell: shell.id, ...(answer ? { e2e: answer } : {}), ...(auth ? { auth } : {}) });
    ready = true;
    for (const bytes of pending) {
      for (let at = 0; at < bytes.length; at += CHUNK_BYTES) {
        const chunk = bytes.subarray(at, Math.min(bytes.length, at + CHUNK_BYTES));
        emitChunk(active, Buffer.from(chunk).toString("base64"));
      }
    }
    void proc.exited.then(async (code) => {
      if (sessions.get(msg.session) !== active) return;
      flushOutput();
      await active!.tx;
      if (sessions.get(msg.session) !== active) return;
      sessions.delete(msg.session);
      try { active!.terminal.close(); } catch {}
      emit(send, { t: "terminal", session: msg.session, event: "exit", code });
      logger.info(`remote shell ${shell.id} exited (${code})`);
    });
    logger.info(`remote shell opened (${shell.id}${e2e ? ", pq-e2e" : ""})`); // Shell input and output are never written to logs.
  } catch (error) {
    opening.delete(msg.session);
    if (active) sessions.delete(msg.session);
    fail(send, msg.session, error instanceof Error ? error.message : "Could not start this shell.");
  }
}

export function handleMessage(logger: Logger, msg: TerminalServerMsg, send: (message: TerminalDeviceMsg) => void) {
  if (!SESSION_ID.test(msg.session)) return;
  if (msg.action === "open") { void openSession(logger, msg, send); return; }
  if (isBrowserSession(msg.session)) return handleBrowserMessage(msg);
  const active = sessions.get(msg.session);
  if (!active) return;
  if (msg.action === "close") return close(msg.session);
  if (!terminalPolicy().enabled) { close(msg.session); return; } // switched off while open

  const applyAction = (m: { action: "input"; data: string } | { action: "input-batch"; chunks: any[] } | { action: "resize"; cols: number; rows: number }) => {
    if (sessions.get(active.id) !== active) return;
    if (m.action === "resize") {
      try { active.terminal.resize(m.cols, m.rows); } catch { close(msg.session); }
      return;
    }
    if (m.action === "input") {
      if (ownerPolicy().readOnly) { close(msg.session); return; }
      try { active.terminal.write(m.data); } catch { close(msg.session); }
      return;
    }
    if (m.action === "input-batch") {
      if (ownerPolicy().readOnly) { close(msg.session); return; }
      try {
        for (const chunk of m.chunks) {
          active.terminal.write(chunk.encoding === "binary" ? Buffer.from(chunk.data, "base64") : chunk.data);
        }
      } catch { close(msg.session); }
    }
  };

  if (msg.action === "e2e") {
    const pq = active.e2e;
    if (!pq) { close(msg.session); return; }
    const step = async () => {
      try {
        const inner = await pq.decrypt<any>("c", { sid: msg.sid, seq: msg.seq, iv: msg.iv, ct: msg.ct });
        if (!inner || typeof inner !== "object") throw new Error("bad shell e2e frame");
        if (inner.action === "input" && typeof inner.data === "string" && inner.data.length > 0 && inner.data.length <= 4096)
          return applyAction({ action: "input", data: inner.data });
        if (inner.action === "input-batch" && validTerminalInputBatch(inner.chunks))
          return applyAction({ action: "input-batch", chunks: inner.chunks });
        if (inner.action === "resize" && Number.isInteger(inner.cols) && inner.cols >= 20 && inner.cols <= 300 && Number.isInteger(inner.rows) && inner.rows >= 5 && inner.rows <= 100)
          return applyAction({ action: "resize", cols: inner.cols, rows: inner.rows });
        close(msg.session);
      } catch {
        close(msg.session);
      }
    };
    active.rx = active.rx.then(step, step);
    return;
  }

  // Never allow unencrypted shell commands/resize if this session negotiated PQ E2E
  if (active.e2e) { close(msg.session); return; }
  if (msg.action === "resize" || msg.action === "input" || msg.action === "input-batch") applyAction(msg);
}

export function closeAll() {
  for (const id of sessions.keys()) close(id);
}
