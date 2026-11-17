import { homedir } from "node:os";
import { CONNECTORS, findBinary } from "./agents.ts";
import { DAEMON_VERSION } from "../shared/version.ts";
import type { AgentUsage, AgentUsageWindow } from "../shared/agentusage.ts";

const TIMEOUT_MS = 15_000;
const OUTPUT_CAP = 48 * 1024;
const DETAIL_CAP = 10 * 1024;
const WINDOWS = process.platform === "win32";
const HOME = homedir();
const ENV_KEEP = [
  "PATH", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USER", "USERNAME", "LANG",
  "HOMEDRIVE", "HOMEPATH", "ProgramData", "ProgramFiles", "COMSPEC", "PATHEXT", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
  "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
];

type JsonRpcMessage = { id?: number; result?: Json; error?: { message?: string } };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const safeText = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[account]").trim();

function environment() {
  const env: Record<string, string> = {};
  for (const key of ENV_KEEP) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME ??= HOME;
  env.USERPROFILE ??= HOME;
  return env;
}

function command(bin: string, args: string[]) {
  if (!WINDOWS || !/\.(cmd|bat)$/i.test(bin)) return { argv: [bin, ...args], wrapped: false };
  // These are fixed, non-user-controlled usage commands. Reject shell metacharacters in the
  // discovered path and arguments before using cmd.exe for a Windows package-manager shim.
  if (/[%!&|<>^\r\n]/.test(bin) || args.some((arg) => !/^[A-Za-z0-9_./:=+-]+$/.test(arg)))
    throw new Error("unsafe Windows CLI shim path or arguments");
  const shell = process.env.ComSpec || "cmd.exe";
  return { argv: [shell, "/d", "/s", "/c", `""${bin}" ${args.join(" ")}"`], wrapped: true };
}

async function readCapped(stream: ReadableStream<Uint8Array>, cap: number) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "", overflow = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > cap) { text = text.slice(0, cap); overflow = true; await reader.cancel(); break; }
    }
    text += decoder.decode();
  } finally { reader.releaseLock(); }
  return { text: safeText(text), overflow };
}

function kill(proc: Bun.Subprocess, wrapped: boolean) {
  if (WINDOWS && wrapped && proc.pid) {
    try {
      const p = Bun.spawn(["taskkill.exe", "/pid", String(proc.pid), "/t", "/f"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
      void p.exited;
      proc.kill();
    } catch { proc.kill(); }
  } else proc.kill();
}

async function runCli(bin: string, args: string[]) {
  const spec = command(bin, args);
  const proc = Bun.spawn(spec.argv, { cwd: HOME, env: environment(), stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const stdoutTask = readCapped(proc.stdout as ReadableStream<Uint8Array>, OUTPUT_CAP);
  const stderrTask = readCapped(proc.stderr as ReadableStream<Uint8Array>, 4 * 1024);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; kill(proc, spec.wrapped); }, TIMEOUT_MS);
  let exit = -1;
  try { exit = await proc.exited; }
  finally { clearTimeout(timer); }
  const [stdout, stderr] = await Promise.all([stdoutTask, stderrTask]);
  if (timedOut) throw new Error("usage command timed out");
  if (stdout.overflow || stderr.overflow) throw new Error("usage command returned too much output");
  if (exit !== 0) {
    const hint = stderr.text.split("\n").map((line) => line.trim()).find(Boolean);
    throw new Error(hint ? hint.slice(0, 180) : `usage command exited with code ${exit}`);
  }
  if (!stdout.text) throw new Error("usage command returned no data");
  return stdout.text;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 8) return "…";
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => scrub(v, depth + 1));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value).slice(0, 100)) {
    out[key] = /email|account.?id|user.?id|auth|credential|secret/i.test(key) ? "[hidden]" : scrub(v, depth + 1);
  }
  return out;
}

function details(value: unknown, fallback: string) {
  const text = typeof value === "string" ? safeText(value) : value === null || value === undefined ? fallback : JSON.stringify(scrub(value), null, 2) ?? fallback;
  return (text || fallback).slice(0, DETAIL_CAP);
}

function collectWindows(value: unknown, out: AgentUsageWindow[] = [], depth = 0): AgentUsageWindow[] {
  if (depth > 8 || value === null || value === undefined) return out;
  if (Array.isArray(value)) { for (const v of value.slice(0, 100)) collectWindows(v, out, depth + 1); return out; }
  if (!isRecord(value)) return out;

  const first = (...keys: string[]) => keys.map((k) => value[k]).find((v) => v !== undefined && v !== null);
  const usedValue = first("usedPercent", "used_percentage", "percentUsed", "usagePercent", "usage_percent");
  const remainingFraction = first("remaining_fraction", "remainingFraction");
  const remainingPercent = first("remainingPercent", "remaining_percentage");
  let usedPercent = typeof usedValue === "number" ? usedValue : undefined;
  if (usedPercent === undefined && typeof remainingFraction === "number") usedPercent = (1 - remainingFraction) * 100;
  if (usedPercent === undefined && typeof remainingPercent === "number") usedPercent = 100 - remainingPercent;

  if (usedPercent !== undefined && Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100) {
    const duration = first("windowDurationMins", "window_duration_mins", "durationMins");
    const durationLabel = typeof duration === "number" ? (duration >= 10_080 ? `${Math.round(duration / 10_080)}w` : duration >= 1440 ? `${Math.round(duration / 1440)}d` : duration >= 60 ? `${Math.round(duration / 60)}h` : `${duration}m`) : "";
    const name = first("label", "modelName", "model", "limitName", "windowName", "name");
    const label = typeof name === "string" ? name : durationLabel || "Quota window";
    const reset = first("resetsAt", "resetAt", "reset_at", "resetTime", "reset_time");
    let resetsAt: number | undefined;
    if (typeof reset === "number" && Number.isFinite(reset)) resetsAt = reset < 10_000_000_000 ? reset * 1000 : reset;
    if (typeof reset === "string") { const parsed = Date.parse(reset); if (Number.isFinite(parsed)) resetsAt = parsed; }
    const key = `${label}:${Math.round(usedPercent)}`;
    if (!out.some((w) => `${w.label}:${Math.round(w.usedPercent)}` === key)) out.push({ label, usedPercent: Math.round(usedPercent), ...(resetsAt ? { resetsAt } : {}) });
  }

  for (const v of Object.values(value)) collectWindows(v, out, depth + 1);
  return out;
}

function textWindows(text: string): AgentUsageWindow[] {
  const found: AgentUsageWindow[] = [];
  for (const line of text.split(/\r?\n/).slice(0, 100)) {
    const match = line.match(/(\d+(?:\.\d+)?)\s*%\s*(used|remaining|left)/i);
    if (!match) continue;
    const number = Number(match[1]);
    const usedPercent = Math.round(/used/i.test(match[2]!) ? number : 100 - number);
    const label = line.replace(match[0], "").replace(/[|•\s:–-]+/g, " ").trim() || "Quota window";
    if (usedPercent >= 0 && usedPercent <= 100) found.push({ label, usedPercent });
  }
  return found;
}

function quotaWindows(value: unknown, text = "") {
  const windows = collectWindows(value);
  return windows.length ? windows : textWindows(text);
}

function responseValue(value: unknown): unknown {
  if (!isRecord(value)) return value;
  if (typeof value.response === "string") return value.response;
  if (typeof value.result === "string") return value.result;
  if (isRecord(value.result)) return value.result;
  if (Array.isArray(value.content)) return value.content.map((part) => isRecord(part) && typeof part.text === "string" ? part.text : "").filter(Boolean).join("\n");
  return value;
}

function make(c: typeof CONNECTORS[number], installed: boolean, kind: AgentUsage["kind"], summary: string, windows: AgentUsageWindow[] = [], detail = ""): AgentUsage {
  return { id: c.id, name: c.name, installed, checkedAt: Date.now(), kind, summary, windows, detail: detail.slice(0, DETAIL_CAP) };
}

function rateLimitWindows(value: unknown): AgentUsageWindow[] {
  if (!isRecord(value)) return [];
  const windows: AgentUsageWindow[] = [];
  for (const slot of ["primary", "secondary"]) {
    const w = value[slot];
    if (!isRecord(w) || typeof w.usedPercent !== "number") continue;
    const duration = typeof w.windowDurationMins === "number" ? w.windowDurationMins : undefined;
    const label = duration === undefined ? (slot === "primary" ? "Primary" : "Secondary") : duration >= 10_080 ? `${Math.round(duration / 10_080)}w` : duration >= 1440 ? `${Math.round(duration / 1440)}d` : duration >= 60 ? `${Math.round(duration / 60)}h` : `${duration}m`;
    windows.push({ label, usedPercent: Math.round(Math.max(0, Math.min(100, w.usedPercent))), ...(typeof w.resetsAt === "number" ? { resetsAt: w.resetsAt * 1000 } : {}) });
  }
  return windows;
}

function codexChannel(stream: ReadableStream<Uint8Array>) {
  const waiting = new Map<number, { resolve: (message: JsonRpcMessage) => void; reject: (error: Error) => void }>();
  const received = new Map<number, JsonRpcMessage>();
  let ended = false;
  let readError: Error | null = null;
  const fail = (error: Error) => {
    readError = error;
    for (const waiter of waiting.values()) waiter.reject(error);
    waiting.clear();
  };
  void (async () => {
    const reader = stream.getReader(), decoder = new TextDecoder();
    let buffer = "", total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > OUTPUT_CAP) throw new Error("Codex usage response was too large");
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1); newline = buffer.indexOf("\n");
          if (!line) continue;
          let message: JsonRpcMessage;
          try { message = JSON.parse(line) as JsonRpcMessage; } catch { continue; }
          if (typeof message.id !== "number") continue;
          const waiter = waiting.get(message.id);
          if (waiter) { waiting.delete(message.id); waiter.resolve(message); } else received.set(message.id, message);
        }
      }
      if (buffer.trim()) {
        try {
          const message = JSON.parse(buffer) as JsonRpcMessage;
          if (typeof message.id === "number") { const waiter = waiting.get(message.id); if (waiter) { waiting.delete(message.id); waiter.resolve(message); } else received.set(message.id, message); }
        } catch {}
      }
    } catch (e) { fail(e instanceof Error ? e : new Error(String(e))); }
    finally { ended = true; reader.releaseLock(); for (const w of waiting.values()) w.reject(readError ?? new Error("Codex app-server closed early")); waiting.clear(); }
  })();
  return {
    wait(id: number) {
      const message = received.get(id);
      if (message) { received.delete(id); return Promise.resolve(message); }
      if (readError) return Promise.reject(readError);
      if (ended) return Promise.reject(new Error("Codex app-server closed early"));
      return new Promise<JsonRpcMessage>((resolve, reject) => waiting.set(id, { resolve, reject }));
    },
    fail,
  };
}

async function codexUsage(bin: string) {
  const spec = command(bin, ["app-server", "--listen", "stdio://"]);
  const proc = Bun.spawn(spec.argv, { cwd: HOME, env: environment(), stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const channel = codexChannel(proc.stdout as ReadableStream<Uint8Array>);
  const stderrTask = readCapped(proc.stderr as ReadableStream<Uint8Array>, 4 * 1024);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; channel.fail(new Error("Codex usage query timed out")); kill(proc, spec.wrapped); }, TIMEOUT_MS);
  const send = (message: unknown) => { proc.stdin.write(JSON.stringify(message) + "\n"); };
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "doroko", version: DAEMON_VERSION } } });
    const initialized = await channel.wait(1);
    if (initialized.error) throw new Error(initialized.error.message || "Codex app-server initialization failed");
    send({ method: "initialized", params: {} });
    send({ id: 2, method: "account/rateLimits/read", params: {} });
    const response = await channel.wait(2);
    if (response.error) throw new Error(response.error.message || "Codex did not return usage data");
    proc.stdin.end();
    return isRecord(response.result) ? response.result.rateLimits : undefined;
  } finally {
    clearTimeout(timer);
    try { proc.stdin.end(); } catch {}
    if (!timedOut && proc.exitCode === null) await Promise.race([proc.exited.catch(() => -1), new Promise((resolve) => setTimeout(resolve, 500))]);
    if (proc.exitCode === null) kill(proc, spec.wrapped);
    await Promise.all([proc.exited.catch(() => -1), stderrTask]);
  }
}

async function readOne(c: typeof CONNECTORS[number], bin: string): Promise<AgentUsage> {
  if (c.id === "antigravity") {
    const raw = await runCli(bin, ["-p", "/usage", "--output-format", "json"]);
    const parsed = parseJson(raw);
    if (isRecord(parsed) && parsed.status === "ERROR") throw new Error(typeof parsed.error === "string" ? parsed.error : "Antigravity could not read quota status");
    const report = responseValue(parsed ?? raw);
    const rendered = details(report, raw);
    const windows = quotaWindows(report, rendered);
    return make(c, true, "quota", windows.length ? "Current model quota" : "Quota report", windows, rendered);
  }
  if (c.id === "claude-code") {
    const raw = await runCli(bin, ["-p", "/usage", "--output-format", "json"]);
    const parsed = parseJson(raw);
    const report = responseValue(parsed ?? raw);
    const rendered = details(report, raw);
    const windows = quotaWindows(report, rendered);
    return make(c, true, "quota", windows.length ? "Plan usage" : "Plan and session usage", windows, rendered);
  }
  if (c.id === "codex") {
    const rateLimits = await codexUsage(bin);
    const windows = rateLimitWindows(rateLimits);
    return make(c, true, windows.length ? "quota" : "unavailable", windows.length ? "Account quota" : "Quota unavailable for this sign-in", windows, rateLimits ? details(rateLimits, "") : "");
  }
  if (c.id === "opencode") {
    const raw = await runCli(bin, ["stats", "--json", "--days", "7", "--cost"]);
    const parsed = parseJson(raw);
    const report = parsed ?? raw;
    return make(c, true, "usage", "Local usage over the last 7 days", [], details(report, raw));
  }
  return make(c, true, "unavailable", "No usage reader is configured for this CLI");
}

let usageCache: { at: number; data: AgentUsage[] } | null = null;
let usageInFlight: Promise<AgentUsage[]> | null = null;

export function getAgentUsage(): Promise<AgentUsage[]> {
  if (usageCache && Date.now() - usageCache.at < 15_000) return Promise.resolve(usageCache.data);
  if (usageInFlight) return usageInFlight;
  usageInFlight = Promise.all(CONNECTORS.map(async (c) => {
    const bin = findBinary(c);
    if (!bin) return make(c, false, "unavailable", "CLI not found");
    try { return await readOne(c, bin); }
    catch (e) { return make(c, true, "error", e instanceof Error ? e.message.slice(0, 180) : "Could not read usage"); }
  })).then((data) => {
    usageCache = { at: Date.now(), data };
    return data;
  }).finally(() => { usageInFlight = null; });
  return usageInFlight;
}
