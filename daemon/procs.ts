import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { platform } from "node:os";
import type { ProcessBlock } from "./bridge/types.ts";
import { agentEnv } from "./agentenv.ts";
import { PROC_LIMITS } from "./proclimits.ts";
import { oneShot, pickShell } from "./shellexec.ts";

/**
 * Background processes an agent started in its workspace (a dev server, a test watcher, a long build), so it does not block its own reply
 * on them. They belong to a conversation: they keep running between its replies, show as a card in it (the person can stop them there), and
 * end when the person stops them, the agent does, the conversation is deleted, they reach their time limit, or the daemon stops.
 * They run as the person's user, like everything the agent already runs; the output is kept in memory (the last part only).
 */
export { PROC_LIMITS };

type Line = { seq: number; at: number; err: boolean; text: string };
type Proc = {
  id: string; owner: string; name: string; command: string; cwd: string; shell: string; startedAt: number; endedAt?: number;
  state: "running" | "exited" | "stopped"; code?: number | null; urls: string[];
  lines: Line[]; bytes: number; seq: number; dropped: number;
  /** The unfinished last line of each stream (a prompt, a progress bar as it stands now). */
  partial: { out: string; err: string };
  /** Goes up with every change someone following it should see; `changed` wakes them. */
  rev: number; changed: Set<() => void>;
  proc: Bun.Subprocess; timer: ReturnType<typeof setTimeout>;
  show?: (b: ProcessBlock) => void;
  listeners: Set<(p: Proc, line?: Line) => void>;
};
const procs = new Map<string, Proc>();

const URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[a-z0-9-]+\.localhost)(?::\d{2,5})?(?:\/[^\s"'`<>)\]]*)?/gi;
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g;
const clean = (s: string) => s.replace(ANSI, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

/** Ending a process tree without blocking the daemon: its direct connections (WebRTC in this process) keep running meanwhile. */
function killTreeAsync(pid: number) {
  try {
    if (process.platform === "win32") Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    else { Bun.spawn(["pkill", "-TERM", "-P", String(pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); process.kill(pid, "SIGTERM"); setTimeout(() => { try { process.kill(pid, "SIGKILL"); } catch {} }, 3000); }
  } catch { /* already gone */ }
}
function killTree(pid: number) {
  try {
    if (platform() === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    else { spawnSync("pkill", ["-TERM", "-P", String(pid)], { stdio: "ignore", timeout: 5000 }); process.kill(pid, "SIGTERM"); setTimeout(() => { try { process.kill(pid, "SIGKILL"); } catch {} }, 3000); }
  } catch { /* already gone */ }
}

const block = (p: Proc): ProcessBlock => ({
  k: "process", id: p.id, name: p.name, command: p.command.slice(0, 600), state: p.state, at: p.startedAt,
  ...(p.state !== "running" ? { code: p.code ?? null, endedAt: p.endedAt } : {}), ...(p.urls.length ? { urls: p.urls.slice(0, 4) } : {}),
});
const emit = (p: Proc, line?: Line) => { for (const f of [...p.listeners]) { try { f(p, line); } catch {} } };
const touch = (p: Proc) => { p.rev++; for (const f of [...p.changed]) f(); };
const show = (p: Proc) => { try { p.show?.(block(p)); } catch {} };

function push(p: Proc, text: string, err: boolean) {
  const t = clean(text);
  const line: Line = { seq: ++p.seq, at: Date.now(), err, text: t.length > PROC_LIMITS.line ? t.slice(0, PROC_LIMITS.line) + "…" : t };
  p.lines.push(line); p.bytes += line.text.length + 1;
  while (p.bytes > PROC_LIMITS.keepBytes && p.lines.length > 1) { p.bytes -= p.lines.shift()!.text.length + 1; p.dropped++; }
  let found = false;
  for (const m of t.matchAll(URL_RE)) {
    const u = m[0].replace(/[.,;:]+$/, "").replace("0.0.0.0", "localhost");
    if (!p.urls.includes(u) && p.urls.length < 8) { p.urls.push(u); found = true; }
  }
  if (found) show(p);
  emit(p, line);
  touch(p);
}

/** What a terminal would show of a line that redraws itself with carriage returns (a progress bar): its last state. */
export function lastDrawn(s: string) {
  let end = s.length;
  while (end && s[end - 1] === "\r") end--;
  return s.slice(s.lastIndexOf("\r", end - 1) + 1, end);
}

async function pump(p: Proc, stream: ReadableStream<Uint8Array>, err: boolean) {
  const dec = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of stream) {
      const parts = (buf + dec.decode(chunk, { stream: true })).split("\n");
      buf = parts.pop()!;
      for (const l of parts) push(p, lastDrawn(l), err);
      if (buf.length > PROC_LIMITS.line * 4) { push(p, lastDrawn(buf), err); buf = ""; }
      const now = clean(lastDrawn(buf)).slice(0, PROC_LIMITS.line), side = err ? "err" : "out";
      if (now !== p.partial[side]) { p.partial[side] = now; touch(p); }
    }
  } catch { /* the process went away */ }
  p.partial[err ? "err" : "out"] = "";
  if (buf) push(p, lastDrawn(buf), err);
}

/** Start a command in the background. `owner` is the conversation (or the session, outside chat) it belongs to. */
export function start(o: { owner: string; command: string; cwd: string; name?: string; shell?: string; hours?: number; show?: (b: ProcessBlock) => void }) {
  const mine = [...procs.values()].filter((p) => p.owner === o.owner && p.state === "running");
  if (mine.length >= PROC_LIMITS.perConversation) throw new Error(`at most ${PROC_LIMITS.perConversation} background processes per conversation: stop one first (process.list)`);
  if ([...procs.values()].filter((p) => p.state === "running").length >= PROC_LIMITS.total) throw new Error("too many background processes on this device: stop some first");
  const shell = pickShell(o.shell);
  const env = agentEnv({}, o.cwd);
  for (const k of Object.keys(env)) if (/^DOROKO_/i.test(k)) delete env[k]; // never hand the bridge token or the daemon's settings on
  const child = Bun.spawn(oneShot(shell.id, shell.exe, o.command), { cwd: o.cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const hours = Math.min(o.hours ?? PROC_LIMITS.defaultHours, PROC_LIMITS.maxHours);
  const p: Proc = {
    id: randomBytes(8).toString("hex"), owner: o.owner, name: (o.name || o.command.split("\n")[0]!).slice(0, 80), command: o.command, cwd: o.cwd, shell: shell.id,
    startedAt: Date.now(), state: "running", urls: [], lines: [], bytes: 0, seq: 0, dropped: 0, partial: { out: "", err: "" }, rev: 0, changed: new Set(), proc: child, listeners: new Set(), show: o.show,
    timer: setTimeout(() => { push(p, `[Doroko stopped this process: it reached its ${hours} h limit]`, true); stopProc(p); }, hours * 3600_000),
  };
  procs.set(p.id, p);
  void Promise.all([pump(p, child.stdout as ReadableStream<Uint8Array>, false), pump(p, child.stderr as ReadableStream<Uint8Array>, true), child.exited]).then(() => {
    clearTimeout(p.timer);
    if (p.state === "running") { p.state = "exited"; p.code = child.exitCode; }
    p.endedAt = Date.now();
    show(p); emit(p); touch(p);
    pruneEnded();
  });
  show(p);
  return p;
}

function stopProc(p: Proc) {
  if (p.state !== "running") return;
  p.state = "stopped"; p.code = null;
  clearTimeout(p.timer);
  killTreeAsync(p.proc.pid);
  show(p);
}

/** Ended processes are kept a while so their output can still be read; then (or when there are too many) they go. */
function pruneEnded() {
  const ended = [...procs.values()].filter((p) => p.state !== "running").sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
  const old = Date.now() - 6 * 3600_000;
  for (const [i, p] of ended.entries()) if ((p.endedAt ?? 0) < old || i < ended.length - 40) procs.delete(p.id);
}

export function get(owner: string, id: string) {
  const p = procs.get(id);
  if (!p || p.owner !== owner) throw new Error("no background process with that id in this conversation");
  return p;
}
export const list = (owner: string) => [...procs.values()].filter((p) => p.owner === owner);
export function stop(owner: string, id: string) { const p = get(owner, id); stopProc(p); return describe(p); }
/** Every process of a conversation (it was deleted), or of a session that ended outside chat. */
export function stopAll(owner: string) { for (const p of list(owner)) stopProc(p); }
/** The daemon is stopping: nothing it started may outlive it. */
export function stopEverything() { for (const p of procs.values()) if (p.state === "running") { p.state = "stopped"; killTree(p.proc.pid); } }

export function describe(p: Proc) {
  return { id: p.id, name: p.name, command: p.command, state: p.state, ...(p.state !== "running" ? { exitCode: p.code ?? null } : {}), startedAt: p.startedAt, ...(p.endedAt ? { endedAt: p.endedAt } : {}), urls: p.urls, lines: p.seq, shell: p.shell };
}

/** Output lines after `after` (a seq), the last `tail` of them, optionally only those matching `grep`. */
export function logs(p: Proc, o: { after?: number; tail?: number; grep?: RegExp }) {
  let lines = p.lines.filter((l) => l.seq > (o.after ?? 0));
  if (o.grep) lines = lines.filter((l) => o.grep!.test(l.text));
  const tail = o.tail ?? 100;
  const cut = lines.length > tail;
  lines = lines.slice(-tail);
  return { ...describe(p), last: p.seq, ...(p.dropped && (o.after ?? 0) < p.lines[0]!.seq ? { dropped: p.dropped } : {}), ...(cut ? { more: "older lines matched too: raise tail, or use after" } : {}), output: lines.map((l) => (l.err ? "! " : "") + l.text).join("\n") };
}

/** How long new output gathers before it is sent: a chatty build then sends a few batches a second, not one message per line. */
const GATHER_MS = 80;
/**
 * Live output for the dashboard: the lines after `after`, as soon as anything changed since `rev` (or when `wait` ms pass). The caller asks
 * again with what it got, so nothing is sent twice and nothing is missed when a connection drops in between. `done`: no more will come.
 */
export async function follow(p: Proc, o: { after: number; rev: number; wait: number; tail: number }) {
  if (p.rev === o.rev && !p.endedAt && o.wait > 0) {
    await new Promise<void>((resolve) => {
      const end = () => { clearTimeout(t); p.changed.delete(end); resolve(); };
      const t = setTimeout(end, o.wait);
      p.changed.add(end);
    });
    if (p.rev !== o.rev && !p.endedAt) await Bun.sleep(GATHER_MS);
  }
  let i = p.lines.length;
  while (i > 0 && p.lines[i - 1]!.seq > o.after && p.lines.length - i < o.tail) i--;
  const rows = p.lines.slice(i);
  return {
    rows: rows.map((l): [number, 0 | 1, string] => [l.seq, l.err ? 1 : 0, l.text]), last: p.seq, rev: p.rev, state: p.state, done: !!p.endedAt,
    ...(p.partial.out || p.partial.err ? { partial: [p.partial.out, p.partial.err].filter(Boolean).join("\n") } : {}),
    ...(rows.length && rows[0]!["seq"] > o.after + 1 ? { gap: true } : {}), // older lines are gone, or were more than `tail`
  };
}

/** Call `fn` on every new line and when the process ends, until the returned function is called. */
export function watch(p: Proc, fn: (p: Proc, line?: { text: string }) => void): () => void {
  p.listeners.add(fn);
  return () => p.listeners.delete(fn);
}

process.once("exit", stopEverything);
