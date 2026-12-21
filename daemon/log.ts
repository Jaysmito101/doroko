import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_LOG_MSG, type LogEntry } from "../shared/protocol.ts";

const MAX_FILE_BYTES = 1_000_000; // rotate: daemon.log -> daemon.log.1 (keeps ~2MB total)
/** Device-local rotating log. Never pass secrets to log(). */
export class Logger {
  private seq = 0;
  private readonly path: string;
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
  }
  info = (m: unknown) => this.log("info", m);
  warn = (m: unknown) => this.log("warn", m);
  error = (m: unknown) => this.log("error", m);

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

export function clearLogFiles(dir: string, days = 0) {
  const entries = readLogEntries(dir);
  const cutoff = Date.now() - days * 86400000;
  const kept = entries.filter((e,i) => i === entries.length - 1 || (days && e.ts >= cutoff));
  if (kept.length < entries.length) {
    const path = join(dir, "daemon.log");
    writeFileSync(path + ".tmp", kept.map(e => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
    renameSync(path + ".tmp", path);
    rmSync(path + ".1", { force: true });
  }
  return { removed: entries.length - kept.length, kept: kept.length };
}

export function logPage(dir: string, p: Record<string, unknown>) {
  const entries = readLogEntries(dir);
  const counts = { info: 0, warn: 0, error: 0 };
  const query = String(p.q ?? "").toLowerCase();
  const matches = entries.filter(e => {
    counts[e.level]++;
    return (!p.level || p.level === e.level) && e.msg.toLowerCase().includes(query);
  });
  const limit = Number(p.limit);
  const after = p.after !== undefined;
  const window = matches.filter(e => after ? e.seq > Number(p.after) : !p.before || e.seq < Number(p.before));
  const rows = after ? window.slice(0, limit) : window.slice(-limit);
  return { rows, counts, newest: entries.at(-1)?.seq ?? 0, total: matches.length,
    pos: rows.length ? matches.indexOf(rows.at(-1)!) + 1 : 0, hasMore: !after && window.length > limit };
}
