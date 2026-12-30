import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { constants, homedir, setPriority } from "node:os";
import { join } from "node:path";
import { CONNECTORS, findBinary } from "./agents.ts";
import { DAEMON_VERSION } from "../shared/version.ts";
import { type AgentAccount, type AgentUsage, type AgentUsageModel, type AgentUsageWindow, USAGE_EVERY } from "../shared/agentusage.ts";
import * as agentlock from "./agentlock.ts";
import { writeAtomic } from "./atomicfile.ts";
import { resetTime } from "./chatlimits.ts";
import { configDir } from "./paths.ts";
import { agentPolicy } from "./policy.ts";

const TIMEOUT_MS = 30_000; // from when the CLI starts
const OUTPUT_CAP = 48 * 1024;
export const MODEL_OUTPUT_CAP = 4 * 1024 * 1024;
const WINDOWS = process.platform === "win32";
const HOME = homedir();
const ENV_KEEP = [
  "PATH", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USER", "USERNAME", "LANG",
  "HOMEDRIVE", "HOMEPATH", "ProgramData", "ProgramFiles", "COMSPEC", "PATHEXT", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
  "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
];

type JsonRpcMessage = { id?: number; result?: unknown; error?: { message?: string } };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const plainText = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
const safeText = (s: string) => plainText(s).replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[account]").trim();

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
  // These are fixed, non-user-controlled CLI inspection commands. Reject shell metacharacters in the
  // discovered path and arguments before using cmd.exe for a Windows package-manager shim.
  if (/[%!&|<>^\r\n]/.test(bin) || args.some((arg) => !/^[A-Za-z0-9_./:=+-]+$/.test(arg)))
    throw new Error("unsafe Windows CLI shim path or arguments");
  const shell = process.env.ComSpec || "cmd.exe";
  return { argv: [shell, "/d", "/s", "/c", `""${bin}" ${args.join(" ")}"`], wrapped: true };
}

async function readCapped(stream: ReadableStream<Uint8Array>, cap: number, clean = safeText) {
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
  return { text: clean(text), overflow };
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

/**
 * These CLIs are heavy to start. A few at once can keep a small machine so busy that the daemon's connections stall, so at most two run
 * at a time, and below normal priority.
 */
const CLI_AT_ONCE = 2;
let cliRunning = 0;
const cliQueue: (() => void)[] = [];
async function cliTurn<T>(operation: () => Promise<T>): Promise<T> {
  if (cliRunning >= CLI_AT_ONCE) await new Promise<void>((go) => cliQueue.push(go)); // the one that ends hands its place on
  else cliRunning++;
  try { return await operation(); }
  finally { const next = cliQueue.shift(); if (next) next(); else cliRunning--; }
}
function background<P extends Bun.Subprocess<any, any, any>>(proc: P): P {
  try { setPriority(proc.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it ended already, or this system does not allow it */ }
  return proc;
}

const cliLocks = new Map<string, Promise<void>>();

export async function withAgentCliLock<T>(bin: string, operation: () => Promise<T>): Promise<T> {
  const previous = cliLocks.get(bin) ?? Promise.resolve();
  let unlock!: () => void;
  const current = new Promise<void>((resolve) => { unlock = resolve; });
  const tail = previous.then(() => current);
  cliLocks.set(bin, tail);
  await previous;
  try { return await cliTurn(operation); }
  finally { unlock(); if (cliLocks.get(bin) === tail) cliLocks.delete(bin); }
}

async function runCliUnlocked(bin: string, args: string[], outputCap = OUTPUT_CAP, clean = safeText) {
  const spec = command(bin, args);
  const proc = background(Bun.spawn(spec.argv, { cwd: HOME, env: environment(), stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true }));
  const stdoutTask = readCapped(proc.stdout as ReadableStream<Uint8Array>, outputCap, clean);
  const stderrTask = readCapped(proc.stderr as ReadableStream<Uint8Array>, 4 * 1024);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; kill(proc, spec.wrapped); }, TIMEOUT_MS);
  let exit = -1;
  try { exit = await proc.exited; }
  finally { clearTimeout(timer); }
  const [stdout, stderr] = await Promise.all([stdoutTask, stderrTask]);
  if (timedOut) throw new Error("CLI command timed out");
  if (stdout.overflow || (stderr.overflow && exit === 0)) throw new Error("CLI command returned too much output");
  if (exit !== 0) {
    const hint = stderr.text.split("\n").map((line) => line.trim()).find(Boolean);
    if (hint && /^(?:Exception 0x|panic:|fatal error:|runtime:|Segmentation fault)/i.test(hint)) throw new Error("The CLI crashed when it was asked. Try running it in a terminal, or reinstall it.");
    throw new Error(hint ? hint.slice(0, 180) : `CLI command exited with code ${exit}`);
  }
  if (!stdout.text) throw new Error("CLI command returned no data");
  return stdout.text;
}

export function runCli(bin: string, args: string[], outputCap = OUTPUT_CAP, clean = safeText) {
  return withAgentCliLock(bin, () => runCliUnlocked(bin, args, outputCap, clean));
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

function parseJsonOutput(text: string): unknown {
  const value = parseJson(text);
  if (value !== null) return value;
  const rows = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map(parseJson).filter((item) => item !== null);
  return rows.length ? rows : null;
}

function collectWindows(value: unknown, out: AgentUsageWindow[] = [], depth = 0, prefix = ""): AgentUsageWindow[] {
  if (depth > 8 || value === null || value === undefined) return out;
  if (Array.isArray(value)) { for (const v of value.slice(0, 100)) collectWindows(v, out, depth + 1, prefix); return out; }
  if (!isRecord(value)) return out;

  const first = (...keys: string[]) => keys.map((k) => value[k]).find((v) => v !== undefined && v !== null);
  const scope = first("modelDisplayName", "modelName", "model", "limitName", "limitId");
  const nextPrefix = typeof scope === "string" && !prefix.endsWith(scope) ? [prefix, scope].filter(Boolean).join(" · ") : prefix;
  const usedValue = first("usedPercent", "used_percentage", "percentUsed", "usagePercent", "usage_percent");
  const remainingFraction = first("remaining_fraction", "remainingFraction");
  const remainingPercent = first("remainingPercent", "remaining_percentage");
  let usedPercent = typeof usedValue === "number" ? usedValue : undefined;
  if (usedPercent === undefined && typeof remainingFraction === "number") usedPercent = (1 - remainingFraction) * 100;
  if (usedPercent === undefined && typeof remainingPercent === "number") usedPercent = 100 - remainingPercent;

  if (usedPercent !== undefined && Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100) {
    const duration = first("windowDurationMins", "window_duration_mins", "durationMins");
    const durationLabel = typeof duration === "number" ? (duration >= 10_080 ? `${Math.round(duration / 10_080)}w` : duration >= 1440 ? `${Math.round(duration / 1440)}d` : duration >= 60 ? `${Math.round(duration / 60)}h` : `${duration}m`) : "";
    const name = first("label", "windowName", "name");
    const label = [nextPrefix, typeof name === "string" ? name : durationLabel || "Quota window"].filter(Boolean).join(" · ");
    const reset = first("resetsAt", "resetAt", "reset_at", "resetTime", "reset_time");
    let resetsAt: number | undefined;
    if (typeof reset === "number" && Number.isFinite(reset)) resetsAt = reset < 10_000_000_000 ? reset * 1000 : reset;
    if (typeof reset === "string") { const parsed = Date.parse(reset); if (Number.isFinite(parsed)) resetsAt = parsed; }
    const resetText = typeof reset === "string" && !resetsAt ? reset : undefined;
    const key = `${label}:${Math.round(usedPercent)}`;
    if (!out.some((w) => `${w.label}:${Math.round(w.usedPercent)}` === key)) out.push({ label, usedPercent: Math.round(usedPercent), ...(resetsAt ? { resetsAt } : {}), ...(resetText ? { resetText } : {}) });
  }

  const generic = /^(data|result|response|usage|quota|quotas|limits?|rateLimits|windows?|items|models?|primary|secondary)$/i;
  for (const [key, v] of Object.entries(value)) {
    const childPrefix = generic.test(key) ? nextPrefix : [nextPrefix, key].filter(Boolean).join(" · ");
    collectWindows(v, out, depth + 1, childPrefix);
  }
  return out;
}

export function textWindows(text: string): AgentUsageWindow[] {
  const found: AgentUsageWindow[] = [];
  let pendingHeader = "";
  let pendingReset = "";
  const add = (label: string, percent: number, direction: string, resetText = "", resetRaw = "") => {
    const usedPercent = Math.round(/used/i.test(direction) ? percent : 100 - percent);
    if (usedPercent < 0 || usedPercent > 100) return;
    // how far into the window it is ("3h 13m of 5h", "day 3 of 7") changes all the time and is no part of its name
    const normalized = label.replace(/\b(?:\d+[dhm]\s*)+of\s+\d+\s*[dhm]\b|\bday\s+\d+\s+of\s+\d+\b/gi, " ").replace(/[|•·\s:–-]+/g, " ").trim() || "Quota window";
    const resetsAt = (resetRaw ? Date.parse(resetRaw) : 0) || (resetText && resetTime(`resets ${resetText}`, Date.now())) || NaN;
    const window: AgentUsageWindow = { label: normalized, usedPercent,
      ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      ...(resetText && !Number.isFinite(resetsAt) ? { resetText } : {}),
    };
    if (!found.some((w) => w.label === window.label && w.usedPercent === window.usedPercent)) found.push(window);
  };

  for (const rawLine of text.split(/\r?\n/).slice(0, 100)) {
    const line = rawLine.trim();
    if (!line) continue;
    const columns = rawLine.split(/\t+|\s{2,}/).map((part) => part.trim()).filter(Boolean);
    if (columns.length >= 3) {
      const value = columns.find((column) => /\d+(?:\.\d+)?\s*%/.test(column));
      if (value) {
        const valueMatch = value.match(/(\d+(?:\.\d+)?)\s*%/);
        if (valueMatch) {
          const percentColumn = columns.findIndex((column) => column === value);
          const inlineDescriptor = value.slice(0, value.indexOf(valueMatch[0])).trim();
          const descriptorColumn = inlineDescriptor ? percentColumn : Math.max(0, percentColumn - 1);
          const descriptor = inlineDescriptor || columns[descriptorColumn] || "Quota";
          const model = columns.slice(0, descriptorColumn).join(" · ");
          const period = descriptor.replace(/\bLimit\b/ig, "").replace(/\b(?:Remaining|Left|Used)\b/ig, "").trim();
          const label = [model, period].filter(Boolean).join(" · ");
          const reset = [value.slice(value.indexOf(valueMatch[0]) + valueMatch[0].length), ...columns.slice(percentColumn + 1)].map((part) => part.trim()).find((part) => part && part !== "-") ?? "";
          const direction = /\b(?:Remaining|Left)\b/i.test(descriptor) ? "remaining" : "used";
          add(label, Number(valueMatch[1]), direction, reset, reset);
          continue;
        }
      }
    }

    const resetMatch = line.match(/\bresets?\s+(.+?)(?=\s+\d+(?:\.\d+)?\s*%\s*(?:used|remaining|left)\b|$)/i);
    const dateMatch = line.match(/\b\d{4}-\d\d-\d\dT[^\s]+/);
    const resetText = resetMatch?.[1]?.trim().replace(/[.·|]+$/, "") ?? dateMatch?.[0] ?? "";
    const resetRaw = resetText.match(/\d{4}-\d\d-\d\dT[^\s]+/)?.[0] ?? "";
    const beforeReset = resetMatch ? line.replace(resetMatch[0], " ").trim() : dateMatch ? line.replace(dateMatch[0], " ").trim() : line;
    const afterPercent = beforeReset.match(/(\d+(?:\.\d+)?)\s*%\s*(used|remaining|left)/i);
    const beforePercent = beforeReset.match(/\b(used|remaining|left)\s+(\d+(?:\.\d+)?)\s*%/i);
    if (!afterPercent && !beforePercent) {
      if (/\breset/i.test(line) && !/^Last\s+(?:24h|7d)/i.test(line)) {
        pendingHeader = line;
        pendingReset = resetText;
      } else if (/^(?:Current session|Current week(?:\s+\([^)]*\))?|Plan usage)$/i.test(line)) {
        pendingHeader = line;
        pendingReset = "";
      }
      continue;
    }

    const number = Number(afterPercent?.[1] ?? beforePercent?.[2]);
    const direction = afterPercent?.[2] ?? beforePercent?.[1] ?? "used";
    const token = afterPercent?.[0] ?? beforePercent?.[0] ?? "";
    let label = beforeReset.replace(token, "").replace(/\bLimit\b/ig, "").replace(/[|•·\s:–-]+/g, " ").trim();
    let carryReset = "";
    if (!label && pendingHeader) {
      const header = pendingHeader.match(/^(.*?)\s*[·|:]?\s*resets?\b/i);
      label = (header?.[1] ?? pendingHeader).replace(/[|•\s:–-]+/g, " ").trim();
      carryReset = pendingReset;
    }
    add(label, number, direction, resetText || carryReset, resetRaw);
    pendingHeader = "";
    pendingReset = "";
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

function reportText(value: unknown, depth = 0): string {
  if (depth > 8 || value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => reportText(item, depth + 1)).filter(Boolean).join("\n");
  if (!isRecord(value)) return "";
  const preferred = ["response", "result", "content", "text", "message", "messages", "parts", "items", "output", "report", "data", "usage", "quota"];
  const parts = preferred.flatMap((key) => key in value ? [reportText(value[key], depth + 1)] : []).filter(Boolean);
  return [...new Set(parts)].join("\n");
}

function make(c: typeof CONNECTORS[number], installed: boolean, kind: AgentUsage["kind"], summary: string, windows: AgentUsageWindow[] = [], extras: Pick<AgentUsage, "models" | "note" | "account" | "version"> = {}): AgentUsage {
  return { id: c.id, name: c.name, installed, checkedAt: Date.now(), kind, summary, windows, ...extras };
}

function rateLimitWindows(value: unknown): AgentUsageWindow[] {
  if (!isRecord(value)) return [];
  const snapshot = isRecord(value.rateLimits) ? value.rateLimits : value;
  const append = (windows: AgentUsageWindow[], snapshot: unknown, prefix: string) => {
    if (!isRecord(snapshot)) return;
    for (const slot of ["primary", "secondary"]) {
      const w = snapshot[slot];
      if (!isRecord(w) || typeof w.usedPercent !== "number") continue;
      const duration = typeof w.windowDurationMins === "number" ? w.windowDurationMins : undefined;
      const period = duration === undefined ? (slot === "primary" ? "Primary" : "Secondary") : duration >= 10_080 ? "Weekly" : duration >= 1440 ? "Daily" : duration >= 60 ? `${Math.round(duration / 60)} hours` : `${duration} minutes`;
      windows.push({ label: [prefix, period].filter(Boolean).join(" · "), usedPercent: Math.round(Math.max(0, Math.min(100, w.usedPercent))), ...(typeof w.resetsAt === "number" ? { resetsAt: w.resetsAt * 1000 } : {}) });
    }
  };
  const models = value.rateLimitsByLimitId ?? snapshot.rateLimitsByLimitId;
  const modelWindows: AgentUsageWindow[] = [];
  if (isRecord(models)) {
    for (const [id, snapshot] of Object.entries(models)) {
      const label = isRecord(snapshot) ? (typeof snapshot.limitName === "string" ? snapshot.limitName : typeof snapshot.normalModelSlug === "string" ? snapshot.normalModelSlug : id) : id;
      append(modelWindows, snapshot, label === "codex" ? "" : label);
    }
  }
  if (modelWindows.length) return modelWindows;

  const windows: AgentUsageWindow[] = [];
  const prefix = typeof snapshot.limitName === "string" ? snapshot.limitName : typeof snapshot.normalModelSlug === "string" ? snapshot.normalModelSlug : "Account";
  for (const slot of ["primary", "secondary"]) {
    const w = snapshot[slot];
    if (!isRecord(w) || typeof w.usedPercent !== "number") continue;
    append(windows, { [slot]: w }, prefix);
  }
  return windows;
}

function codexChannel(stream: ReadableStream<Uint8Array>, maxBytes = OUTPUT_CAP) {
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
        if (total > maxBytes) throw new Error("Codex app-server response was too large");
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

const text = (v: unknown) => typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : undefined;
const titled = (v: unknown) => text(v)?.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const accountKey = (agent: string, ...id: unknown[]) => id.some(Boolean) ? createHash("sha256").update(JSON.stringify([agent, ...id])).digest("hex").slice(0, 16) : undefined;
const account = (a: AgentAccount): AgentAccount | undefined => { const kept = Object.fromEntries(Object.entries(a).filter(([, v]) => v)); return Object.keys(kept).length ? kept : undefined; };

/** `claude auth status --json`: the CLI says itself who is signed in, so nothing here ever opens its credentials. */
export function claudeAccount(v: unknown): AgentAccount | undefined {
  if (!isRecord(v) || v.loggedIn !== true) return;
  const plan = v.authMethod === "claude.ai";
  return account({ key: accountKey("claude-code", v.email, v.orgId), name: text(v.email) ?? text(v.orgName), plan: plan ? titled(v.subscriptionType) : undefined,
    method: plan ? undefined : v.apiProvider && v.apiProvider !== "firstParty" ? titled(v.apiProvider) : /api/i.test(String(v.authMethod)) ? "API key" : titled(v.authMethod) });
}
/** What Codex's app-server answers to `account/read`. */
export function codexAccount(v: unknown): AgentAccount | undefined {
  const a = isRecord(v) ? v.account : undefined;
  if (!isRecord(a)) return;
  const routing = isRecord(v) && isRecord(v.workspaceRouting) ? v.workspaceRouting.chatgptAccountId : undefined;
  return a.type === "chatgpt" ? account({ key: accountKey("codex", a.email, routing), name: text(a.email), plan: titled(a.planType) }) : account({ method: /api/i.test(String(a.type)) ? "API key" : titled(a.type) });
}
/** `opencode auth list`: the providers it has a sign-in or key for. */
export function openCodeAccount(report: string): AgentAccount | undefined {
  const names = [...report.matchAll(/^\s*[●•]\s+(.+?)\s+(?:oauth|api|wellknown)\s*$/gim)].map((m) => m[1]!);
  return account({ method: [...new Set(names)].join(", ").slice(0, 120) });
}

async function codexUsage(bin: string) {
  const spec = command(bin, ["app-server", "--listen", "stdio://"]);
  const proc = background(Bun.spawn(spec.argv, { cwd: HOME, env: environment(), stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true }));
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
    send({ id: 3, method: "account/read", params: { refreshToken: false } });
    const [response, who] = await Promise.all([channel.wait(2), channel.wait(3).catch(() => undefined)]);
    if (response.error) throw new Error(response.error.message || "Codex did not return usage data");
    proc.stdin.end();
    return { limits: isRecord(response.result) ? response.result : undefined, account: codexAccount(who?.result) };
  } finally {
    clearTimeout(timer);
    try { proc.stdin.end(); } catch {}
    if (!timedOut && proc.exitCode === null) await Promise.race([proc.exited.catch(() => -1), new Promise((resolve) => setTimeout(resolve, 500))]);
    if (proc.exitCode === null) kill(proc, spec.wrapped);
    await Promise.all([proc.exited.catch(() => -1), stderrTask]);
  }
}

export function getCodexModels(bin: string): Promise<unknown[]> {
  return withAgentCliLock(bin, async () => {
    const spec = command(bin, ["app-server", "--listen", "stdio://"]);
    const proc = background(Bun.spawn(spec.argv, { cwd: HOME, env: environment(), stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true }));
    const channel = codexChannel(proc.stdout as ReadableStream<Uint8Array>, 512 * 1024);
    const stderrTask = readCapped(proc.stderr as ReadableStream<Uint8Array>, 4 * 1024);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; channel.fail(new Error("Codex model list timed out")); kill(proc, spec.wrapped); }, TIMEOUT_MS);
    const send = (message: unknown) => { proc.stdin.write(JSON.stringify(message) + "\n"); };
    try {
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "doroko", version: DAEMON_VERSION } } });
      const initialized = await channel.wait(1);
      if (initialized.error) throw new Error(initialized.error.message || "Codex app-server initialization failed");
      send({ method: "initialized", params: {} });

      const models: unknown[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const id = page + 2;
        send({ id, method: "model/list", params: { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) } });
        const response = await channel.wait(id);
        if (response.error) throw new Error(response.error.message || "Codex did not return its model list");
        if (!isRecord(response.result)) break;
        if (Array.isArray(response.result.data)) models.push(...response.result.data.slice(0, 100));
        const next = response.result.nextCursor;
        if (typeof next !== "string" || !next || next === cursor) break;
        cursor = next;
      }
      proc.stdin.end();
      return models;
    } finally {
      clearTimeout(timer);
      try { proc.stdin.end(); } catch {}
      if (!timedOut && proc.exitCode === null) await Promise.race([proc.exited.catch(() => -1), new Promise((resolve) => setTimeout(resolve, 500))]);
      if (proc.exitCode === null) kill(proc, spec.wrapped);
      await Promise.all([proc.exited.catch(() => -1), stderrTask]);
    }
  });
}

function activityNote(text: string) {
  const rows = [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^Last\s+(?:24h|7d)\s*[·|:]\s*[\d,]+\s+requests?\s*[·,]\s*[\d,]+\s+sessions?$/i.test(line)))];
  return rows.length ? `Activity · ${rows.join(" · ")}` : undefined;
}

function scaledCount(value: string) {
  const match = value.replace(/,/g, "").match(/^(\d+(?:\.\d+)?)([KMB])?$/i);
  if (!match) return undefined;
  const factor = match[2]?.toUpperCase() === "K" ? 1_000 : match[2]?.toUpperCase() === "M" ? 1_000_000 : match[2]?.toUpperCase() === "B" ? 1_000_000_000 : 1;
  return Number(match[1]) * factor;
}

function openCodeStatsText(text: string): AgentUsageModel[] {
  const models: AgentUsageModel[] = [];
  let current: AgentUsageModel | null = null;
  const flush = () => { if (current && Object.values(current).some((value) => typeof value === "number")) models.push(current); current = null; };
  for (const rawLine of text.split(/\r?\n/).slice(0, 500)) {
    const line = rawLine.replace(/^\s*[│|]\s?/, "").replace(/\s*[│|]\s*$/, "").trim();
    const model = line.match(/^([A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+)$/);
    if (model) { flush(); current = { name: model[1]! }; continue; }
    if (!current) continue;
    const field = line.match(/^(Messages|Requests|Input Tokens|Prompt Tokens|Output Tokens|Completion Tokens|Total Tokens|Tokens|Cost)\s*(?::)?\s+([\d,.]+[KMB]?|\$[\d,.]+)$/i);
    if (!field) continue;
    const label = field[1]!.toLowerCase();
    const raw = field[2]!.replace(/^\$/, "");
    const amount = label === "cost" ? Number(raw.replace(/,/g, "")) : scaledCount(raw);
    if (amount === undefined || !Number.isFinite(amount)) continue;
    if (/^(messages|requests)$/.test(label)) current.requests = amount;
    else if (/^(input tokens|prompt tokens)$/.test(label)) current.inputTokens = amount;
    else if (/^(output tokens|completion tokens)$/.test(label)) current.outputTokens = amount;
    else if (/^(total tokens|tokens)$/.test(label)) current.totalTokens = amount;
    else if (label === "cost") current.costUsd = amount;
  }
  flush();
  return models;
}

async function readOpenCodeUsage(bin: string) {
  const report = await runCli(bin, ["stats", "--days", "7", "--models"]);
  const models = openCodeStatsText(report);
  if (!models.length) throw new Error("OpenCode stats returned no model breakdown for the last 7 days");
  return models;
}

async function readOne(c: typeof CONNECTORS[number], bin: string): Promise<AgentUsage> {
  if (c.id === "antigravity") {
    const raw = await runCli(bin, ["-p", "/usage", "--output-format", "json"]);
    const parsed = parseJsonOutput(raw);
    if (isRecord(parsed) && parsed.status === "ERROR") throw new Error(typeof parsed.error === "string" ? parsed.error : "Antigravity could not read quota status");
    const report = responseValue(parsed ?? raw);
    const windows = quotaWindows(report, reportText(parsed ?? raw) || (typeof report === "string" ? report : ""));
    return make(c, true, "quota", windows.length ? "Model quota" : "Quota report", windows, windows.length ? {} : { note: "No quota windows were included in the CLI report." });
  }
  if (c.id === "claude-code") {
    // no model is asked. Without these switches each look would leave a conversation behind and start the person's MCP servers
    const ask = ["-p", "/usage", "--output-format", "json"], quiet = [...ask, "--no-session-persistence", "--strict-mcp-config"];
    const raw = await runCli(bin, quiet).catch((e: Error) => { if (/unknown option/i.test(e.message)) return runCli(bin, ask); throw e; });
    const who = await runCli(bin, ["auth", "status", "--json"], OUTPUT_CAP, plainText).then((t) => claudeAccount(parseJson(t)), () => undefined);
    const version = await runCli(bin, ["--version"]).then((t) => /\d+\.\d+\.\d+/.exec(t)?.[0], () => undefined);
    const parsed = parseJson(raw);
    const report = responseValue(parsed ?? raw);
    const reportText = typeof report === "string" ? report : "";
    const windows = quotaWindows(report, reportText);
    return make(c, true, "quota", windows.length ? "Plan usage" : "Plan and session usage", windows, { note: activityNote(reportText), account: who, version });
  }
  if (c.id === "codex") {
    const { limits: rateLimits, account: who } = await withAgentCliLock(bin, () => codexUsage(bin));
    const version = await runCli(bin, ["--version"]).then((t) => /\d+\.\d+\.\d+/.exec(t)?.[0], () => undefined);
    const windows = rateLimitWindows(rateLimits);
    const credits = isRecord(rateLimits) && isRecord(rateLimits.credits) ? rateLimits.credits : undefined;
    const note = credits?.unlimited === true ? "Unlimited credits" : credits?.hasCredits === true && Number(credits.balance) > 0 ? `Additional credit balance · ${credits.balance}` : undefined;
    return make(c, true, windows.length ? "quota" : "unavailable", windows.length ? "Account quota" : "Quota unavailable for this sign-in", windows, { note, account: who, version });
  }
  if (c.id === "opencode") {
    const models = await readOpenCodeUsage(bin);
    const who = await runCli(bin, ["auth", "list"]).then(openCodeAccount, () => undefined);
    return make(c, true, "usage", "Usage over the last 7 days", [], {
      models,
      account: who,
      note: models.length ? "From local OpenCode history" : "No per-model usage totals were reported for the last 7 days.",
    });
  }
  return make(c, true, "unavailable", "No usage reader is configured for this CLI");
}

const usageCache = new Map<string, AgentUsage>();
const usageInFlight = new Map<string, Promise<AgentUsage>>();

function getConnectorUsage(c: typeof CONNECTORS[number], refresh: boolean): Promise<AgentUsage> {
  const inFlight = usageInFlight.get(c.id);
  if (inFlight) return inFlight;
  const cached = usageCache.get(c.id);
  if (!refresh && cached && Date.now() - cached.checkedAt < 15_000) return Promise.resolve(cached);
  const pending = (async () => {
    const bin = findBinary(c);
    if (!bin) return make(c, false, "unavailable", "CLI not found");
    try { return await readOne(c, bin); }
    catch (e) { return make(c, true, "error", e instanceof Error ? e.message.slice(0, 180) : "Could not read usage"); }
  })().then((data) => {
    usageCache.set(c.id, data);
    keep(data);
    return data;
  }).finally(() => { usageInFlight.delete(c.id); });
  usageInFlight.set(c.id, pending);
  return pending;
}

export function getAgentUsage(agent?: string, refresh = false): Promise<AgentUsage[]> {
  const connectors = agent === undefined ? CONNECTORS : CONNECTORS.filter((c) => c.id === agent);
  return Promise.all(connectors.map((c) => getConnectorUsage(c, refresh)));
}

// ---------- what the dashboard shows: the last known answer at once, kept fresh in the background ----------
const keptFile = () => join(configDir(), "agent-usage.json");
let kept: Map<string, AgentUsage> | undefined;
const failures = new Map<string, number>();

function keptNow() {
  if (kept) return kept;
  kept = new Map();
  try {
    const list: unknown = JSON.parse(readFileSync(keptFile(), "utf8"));
    if (Array.isArray(list)) for (const u of list) if (isRecord(u) && CONNECTORS.some((c) => c.id === u.id) && typeof u.checkedAt === "number" && Array.isArray(u.windows)) kept.set(u.id as string, u as AgentUsage);
  } catch { /* the first time */ }
  return kept;
}
/** A check that went wrong does not wipe what is known: that stays, with when it was read and what went wrong since. */
export const merged = (before: AgentUsage | undefined, now: AgentUsage): AgentUsage =>
  now.kind === "error" && before?.installed && before.kind !== "error" ? { ...before, failed: { at: now.checkedAt, why: now.summary } } : now;
function keep(now: AgentUsage) {
  const all = keptNow();
  failures.set(now.id, now.kind === "error" ? (failures.get(now.id) ?? 0) + 1 : 0);
  all.set(now.id, merged(all.get(now.id), now));
  try { if (existsSync(configDir())) writeAtomic(keptFile(), JSON.stringify([...all.values()])); } catch { /* kept in memory */ }
}

/** What is known about one agent right now, from memory: nothing is asked. */
export const knownUsage = (agent: string): AgentUsage | undefined => keptNow().get(agent);
/** Only for tests. */
export const _know = (u: AgentUsage) => { keptNow().set(u.id, u); };

/** Claude Code and Codex have limits that move by the minute. The others are slower to ask and tell less. */
const EVERY: Record<string, number> = { "claude-code": USAGE_EVERY, codex: USAGE_EVERY };
const RARELY = 30 * 60_000, IN_USE = 15 * 60_000, SLOWEST = 4 * 3600_000;
let asked = 0;
/** A browser is looking at this device. */
export const inUse = () => { asked = Date.now(); };
/** How long after the last look at this agent the next one is due: longer when nobody uses the device, and after each failure in a row. */
export const lookAgainAfter = (id: string, busy: boolean, failed: number) => Math.min(SLOWEST, (busy ? EVERY[id] ?? RARELY : RARELY) * 2 ** Math.min(failed, 6));
const lookedAt = (u: AgentUsage | undefined) => Math.max(u?.checkedAt ?? 0, u?.failed?.at ?? 0);
function due(id: string) {
  const age = Date.now() - lookedAt(keptNow().get(id));
  return age < 0 || age >= lookAgainAfter(id, Date.now() - asked < IN_USE || agentlock.all().length > 0, failures.get(id) ?? 0);
}

/** For the dashboard. Without `refresh` it answers from what is kept, and looks again behind it when that is due. */
export async function shownUsage(agent?: string, refresh = false): Promise<AgentUsage[]> {
  const some = CONNECTORS.filter((c) => agent === undefined || c.id === agent), all = keptNow();
  await Promise.all(some.map((c) => {
    if (refresh || !all.has(c.id)) return getConnectorUsage(c, true);
    if (due(c.id)) void getConnectorUsage(c, true);
  }));
  return some.flatMap((c) => all.get(c.id) ?? []);
}

/** Looks by itself every few minutes, one agent at a time, unless the owner switched agents off on this device. */
export function keepUsageFresh() {
  let looking = false;
  setInterval(async () => {
    if (looking || !agentPolicy().enabled) return;
    looking = true;
    try { for (const c of CONNECTORS) if (due(c.id)) await getConnectorUsage(c, true); }
    finally { looking = false; }
  }, 60_000).unref?.();
}
