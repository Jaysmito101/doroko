import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_LOG_MSG, type LogEntry } from "../shared/protocol.ts";

const MAX_FILE_BYTES = 1_000_000; // rotate: daemon.log -> daemon.log.1 (keeps ~2MB total)
const MAX_QUEUE = 2000;

/**
 * Master log: append-only JSONL on disk (source of truth) + an in-memory queue of
 * entries the server hasn't acknowledged yet. Entries carry a monotonic `seq`, and the
 * server tells us the last seq it has on every connect, so nothing is lost or duplicated.
 * NEVER pass secrets/tokens to log().
 */
export class Logger {
  private seq = 0;
  private queue: LogEntry[] = [];
  private readonly path: string;
  onEntry?: () => void;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, "daemon.log");
    this.seq = this.readAll().at(-1)?.seq ?? 0;
  }

  private readFile(p: string): LogEntry[] {
    let text = "";
    try { text = readFileSync(p, "utf8"); } catch { return []; }
    const out: LogEntry[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (Number.isSafeInteger(e.seq) && typeof e.msg === "string") out.push(e);
      } catch {} // tolerate a torn last line after a crash
    }
    return out;
  }
  private readAll = () => [...this.readFile(this.path + ".1"), ...this.readFile(this.path)];

  log(level: LogEntry["level"], msg: unknown) {
    const text = (msg instanceof Error ? msg.stack ?? msg.message : String(msg))
      .replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, MAX_LOG_MSG);
    const e: LogEntry = { seq: ++this.seq, ts: Date.now(), level, msg: text };
    try {
      try { if (statSync(this.path).size > MAX_FILE_BYTES) renameSync(this.path, this.path + ".1"); } catch {}
      appendFileSync(this.path, JSON.stringify(e) + "\n", { mode: 0o600 });
    } catch {} // logging must never crash the daemon
    this.queue.push(e);
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
    this.onEntry?.();
  }
  info = (m: unknown) => this.log("info", m);
  warn = (m: unknown) => this.log("warn", m);
  error = (m: unknown) => this.log("error", m);

  /** Called on every (re)connect with the server's last stored seq. */
  resync(lastSeq: number) {
    if (lastSeq > this.seq) this.seq = lastSeq; // log files were wiped: never reuse old seqs
    this.queue = this.readAll().filter((e) => e.seq > lastSeq).slice(-MAX_QUEUE);
  }
  ack(seq: number) { this.queue = this.queue.filter((e) => e.seq > seq); }
  nextBatch(n = 20): LogEntry[] { return this.queue.slice(0, n); }
}

/** Read-only access to the master log for the CLI (`doroko logs`); never creates or modifies files. */
export function readLogEntries(dir: string): LogEntry[] {
  const out: LogEntry[] = [];
  for (const f of ["daemon.log.1", "daemon.log"]) {
    let text = "";
    try { text = readFileSync(join(dir, f), "utf8"); } catch { continue; }
    for (const line of text.split(String.fromCharCode(10))) {
      if (!line) continue;
      try { const e = JSON.parse(line); if (Number.isSafeInteger(e.seq) && typeof e.msg === "string") out.push(e); } catch {}
    }
  }
  return out;
}

/**
 * Empties the local log file (`doroko logs --clear`). The newest entry is kept on purpose: sequence numbers must keep counting
 * up from where they were (the server de-duplicates by seq), and a running daemon keeps appending after it.
 */
export function clearLogFiles(dir: string): { removed: number; kept: number } {
  const entries = readLogEntries(dir);
  if (entries.length <= 1) return { removed: 0, kept: entries.length };
  rmSync(join(dir, "daemon.log.1"), { force: true });
  writeFileSync(join(dir, "daemon.log"), JSON.stringify(entries.at(-1)) + String.fromCharCode(10), { mode: 0o600 });
  return { removed: entries.length - 1, kept: 1 };
}
