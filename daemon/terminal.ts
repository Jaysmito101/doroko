import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import type { Logger } from "./log.ts";
import { ownerPolicy, terminalPolicy } from "./policy.ts";
import { acceptKeyExchange, isPqEnvelope, type PqEnvelope, type PqSession } from "../shared/pqc.ts";
import { validTerminalInputBatch, type TerminalDeviceMsg, type TerminalServerMsg } from "../shared/protocol.ts";
import { SHELL_ID as BROWSER, handleBrowserMessage, isBrowserSession, openBrowser } from "./browser.ts";
import { authFor } from "./dashauth.ts";
import { ShellRtcConnection } from "./shellrtc.ts";
import { requireClient } from "./account.ts";
import { sessionIn } from "./activity.ts";

type Shell = { id: string; label: string; exe: string; args: string[] };
type Running = { id: string; proc: Bun.Subprocess; terminal: Bun.Terminal; e2e: PqSession; tx: Promise<void>; rx: Promise<void>; send: (m: TerminalDeviceMsg) => void; rtc?: ShellRtcConnection;
  /** No path of its own to the browser (it reached this device through a relay): the same sealed frames travel in the dashboard's channel. */
  inline?: boolean; giveUp?: ReturnType<typeof setTimeout>;
  pendingOutput: string[]; pendingBytes: number };

const SESSION_ID = /^[A-Za-z0-9_-]{16,32}$/;
const MAX_SESSIONS = 3;
const CHUNK_BYTES = 12 * 1024;
const OUTPUT_FLUSH_MS = 4; // coalesce ConPTY/PTY bursts of tiny writes into a few frames; short enough not to delay echo
const MAX_PENDING_OUTPUT_BYTES = 512 * 1024;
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
  clearTimeout(active.giveUp);
  active.rtc?.close();
  try { active.proc.kill(); } catch {}
  try { active.terminal.close(); } catch {}
}

function failActive(active: Running, message: string) {
  if (sessions.get(active.id) !== active) return;
  close(active.id);
  fail(active.send, active.id, message);
}

function queueEncrypted(active: Running, value: unknown, deliver: (env: PqEnvelope) => void) {
  const run = async () => {
    if (sessions.get(active.id) !== active) return;
    try {
      const env = await active.e2e.encrypt("s", value);
      if (sessions.get(active.id) === active) deliver(env);
    } catch { failActive(active, "The encrypted shell channel failed."); }
  };
  active.tx = active.tx.then(run, run);
}

function sendSignal(active: Running, value: unknown) {
  queueEncrypted(active, value, (env) => emit(active.send, { t: "terminal", session: active.id, event: "e2e", ...env }));
}

function sendOutput(active: Running, base64: string) {
  if (sessions.get(active.id) !== active) return;
  if (active.inline) return sendSignal(active, { k: "output", data: base64 });
  const rtc = active.rtc;
  if (!rtc?.isOpen) {
    const bytes = Math.ceil(base64.length * 3 / 4);
    if (active.pendingBytes + bytes > MAX_PENDING_OUTPUT_BYTES) {
      failActive(active, "The direct WebRTC shell connection did not become ready in time.");
      return;
    }
    active.pendingOutput.push(base64);
    active.pendingBytes += bytes;
    return;
  }
  queueEncrypted(active, { k: "output", data: base64 }, (env) => {
    if (sessions.get(active.id) !== active) return;
    if (!rtc.send(JSON.stringify(env))) failActive(active, "The direct WebRTC shell channel closed.");
  });
}

function drainPendingOutput(active: Running) {
  if (sessions.get(active.id) !== active) return;
  const frames = active.pendingOutput;
  active.pendingOutput = [];
  active.pendingBytes = 0;
  for (const frame of frames) sendOutput(active, frame);
}

/** The shell's own connection found no path. The browser asks for the other way then (`inline`); one that does not gets told. */
function noPath(active: Running, rtc: ShellRtcConnection) {
  if (active.rtc !== rtc || active.inline || sessions.get(active.id) !== active) return;
  active.giveUp ??= setTimeout(() => { if (!active.inline) failActive(active, "The direct WebRTC shell connection failed."); }, 30_000);
}
function goInline(active: Running) {
  if (active.inline || active.rtc?.isOpen) throw new Error("The shell is already connected.");
  active.inline = true;
  clearTimeout(active.giveUp);
  active.rtc?.close();
  active.rtc = undefined;
  drainPendingOutput(active);
}

async function acceptShellOffer(active: Running, sdp: string) {
  let opened = false;
  if (active.rtc || active.inline) throw new Error("The shell WebRTC connection is already being set up.");
  const rtc = new ShellRtcConnection({
    onOpen: () => { opened = true; if (sessions.get(active.id) === active) drainPendingOutput(active); },
    onMessage: (raw) => receiveShellFrame(active, raw),
    onClose: () => opened ? failActive(active, "The direct WebRTC shell channel closed.") : noPath(active, rtc),
    onFailure: () => opened ? failActive(active, "The direct WebRTC shell connection failed.") : noPath(active, rtc),
  });
  active.rtc = rtc;
  try {
    const answerSdp = await rtc.answer(sdp);
    if (active.rtc !== rtc) return;
    sendSignal(active, { k: "rtc-answer", sdp: answerSdp });
  } catch (error) {
    if (active.rtc !== rtc) return; // the browser went on without it
    active.rtc = undefined;
    rtc.close();
    throw error;
  }
}

function receiveShellFrame(active: Running, raw: unknown) {
  if (typeof raw !== "string" || raw.length > 64 * 1024) return failActive(active, "Invalid encrypted shell frame.");
  let env: unknown;
  try { env = JSON.parse(raw); } catch { return failActive(active, "Invalid encrypted shell frame."); }
  if (!isPqEnvelope(env, 64 * 1024)) return failActive(active, "Invalid encrypted shell frame.");
  const step = async () => {
    if (sessions.get(active.id) !== active) return;
    if (!terminalPolicy().enabled) return close(active.id);
    try { shellInput(active, await active.e2e.decrypt<any>("c", env)); }
    catch { failActive(active, "An invalid or unauthenticated shell frame was received."); }
  };
  active.rx = active.rx.then(step, step);
}

/** What the browser typed, or its new size. */
function shellInput(active: Running, inner: any) {
  if (!inner || typeof inner !== "object") throw new Error("invalid shell frame");
  if (inner.k === "input-batch" && validTerminalInputBatch(inner.chunks)) {
    if (ownerPolicy().readOnly) return close(active.id);
    for (const chunk of inner.chunks) active.terminal.write(chunk.encoding === "binary" ? Buffer.from(chunk.data, "base64") : chunk.data);
    return;
  }
  if (inner.k === "resize" && Number.isInteger(inner.cols) && inner.cols >= 20 && inner.cols <= 300 && Number.isInteger(inner.rows) && inner.rows >= 5 && inner.rows <= 100) {
    active.terminal.resize(inner.cols, inner.rows);
    return;
  }
  throw new Error("unexpected shell frame");
}

function emitChunk(active: Running, base64: string) {
  sendOutput(active, base64);
}

async function openSession(logger: Logger, msg: Extract<TerminalServerMsg, { action: "open" }>, send: (message: TerminalDeviceMsg) => void) {
  if (msg.shell === BROWSER) return openBrowser(logger, msg, send); // not a shell: the remote browser (its own switch, its own checks)
  if (!terminalPolicy().enabled) return fail(send, msg.session, "The remote shell is turned off on this device. Turn it on there with: doroko terminal on");
  if (ownerPolicy().readOnly) return fail(send, msg.session, "Dashboard shell access is disabled while this device is read-only.");
  if (!msg.e2e) return fail(send, msg.session, "Remote shell requires a post-quantum E2E session. Update the dashboard and try again.");
  try { requireClient(msg.client, "terminal", msg.e2e); sessionIn("Remote shell", msg.client); } catch (e) { return fail(send, msg.session, (e as Error).message); }
  if (sessions.has(msg.session) || opening.has(msg.session)) return fail(send, msg.session, "That terminal session already exists.");
  if (sessions.size + opening.size >= MAX_SESSIONS) return fail(send, msg.session, "This device already has the maximum number of remote shells open.");
  const shell = detectedShells().find((item) => item.id === msg.shell);
  if (!shell) return fail(send, msg.session, "That shell is no longer available on this device. Refresh the shell list.");

  opening.add(msg.session);
  let e2e: PqSession | undefined;
  let answer: Awaited<ReturnType<typeof acceptKeyExchange>>["answer"] | undefined;
  try {
    const kx = await acceptKeyExchange(msg.e2e);
    e2e = kx.session;
    answer = kx.answer;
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
    active = { id: msg.session, proc, terminal: proc.terminal, e2e: e2e!, tx: Promise.resolve(), rx: Promise.resolve(), send, pendingOutput: [], pendingBytes: 0 };
    sessions.set(msg.session, active);
    opening.delete(msg.session);
    active.terminal.resize(msg.cols, msg.rows);
    const auth = authFor("terminal", msg.session, msg.e2e, answer!);
    emit(send, { t: "terminal", session: msg.session, event: "ready", shell: shell.id, e2e: answer!, ...(auth ? { auth } : {}) });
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
      active!.rtc?.close();
      emit(send, { t: "terminal", session: msg.session, event: "exit", code });
      logger.info(`remote shell ${shell.id} exited (${code})`);
    });
    logger.info(`remote shell opened (${shell.id}, pq-e2e, webrtc)`); // Shell input and output are never written to logs.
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

  if (msg.action === "e2e") {
    const step = async () => {
      try {
        const inner = await active.e2e.decrypt<any>("c", { sid: msg.sid, seq: msg.seq, iv: msg.iv, ct: msg.ct });
        if (sessions.get(active.id) !== active) return;
        if (inner?.k === "inline") return goInline(active);
        if (active.inline) return shellInput(active, inner);
        if (inner?.k !== "rtc-offer" || typeof inner.sdp !== "string") throw new Error("unexpected shell signaling frame");
        // not awaited: the browser may give up on it meanwhile and ask for `inline`
        void acceptShellOffer(active, inner.sdp).catch(() => failActive(active, "Could not establish the direct encrypted WebRTC shell channel."));
      } catch {
        failActive(active, "Could not establish the direct encrypted WebRTC shell channel.");
      }
    };
    active.rx = active.rx.then(step, step);
    return;
  }

  // Shell data is accepted only inside the shell's own encrypted session: on its WebRTC DataChannel, or as `e2e` frames once it is `inline`.
  close(msg.session);
}

export function closeAll() {
  for (const id of sessions.keys()) close(id);
}
