import { closeSync, openSync, rmSync, writeSync } from "node:fs";

/**
 * Downloads a large file in pieces. Some connections to a server crawl or are cut while others at the same moment are fast, so a piece
 * whose connection fails or crawls continues on a new one from the byte it had reached. What arrives is not trusted: the caller checks
 * the size and the hash of the whole file.
 */
export type DownloadOptions = {
  size?: number; log?: (m: string) => void;
  /** Go where the address points on to (a GitHub release does). Only for what is checked against a signature. */ follow?: boolean;
  /** No data for this long: the connection is dead. */ stallMs?: number;
  totalMs?: number; piece?: number; parallel?: number;
  /** A connection slower than `slowRate` (bytes a second) over `slowMs` is replaced, up to `swaps` times in all: then the network is just slow. */
  slowMs?: number; slowRate?: number; swaps?: number;
  /** Failures in a row, without a single new byte, before a piece gives up. */ tries?: number; waitMs?: number;
};
class Refused extends Error {}
class NoPieces extends Error {}
const MB = 1024 * 1024;

export async function downloadTo(url: string, dest: string, opts: DownloadOptions = {}): Promise<number> {
  const { size = 0, log = () => {}, stallMs = 30_000, totalMs = 45 * 60_000, piece = 16 * MB, parallel = 3, slowMs = 8000, slowRate = 256 * 1024, tries = 6, waitMs = 1000 } = opts;
  const all = new AbortController(), total = setTimeout(() => all.abort(new Error("download took too long")), totalMs);
  const fd = openSync(dest, "w", 0o700); // plain fd: closed deterministically (Windows will not run an exe that is still open)
  let got = 0, nextPct = 20, swaps = opts.swaps ?? 10, closed = false;
  const count = (n: number) => {
    got += n;
    while (size && nextPct <= 100 && (got / size) * 100 >= nextPct) { log(`downloaded ${nextPct}%`); nextPct += 20; }
  };

  /** One connection. Writes from `from` up to `end` (exclusive; 0 = to the end of the file) and reports each byte count through `took`. */
  const connect = async (from: number, end: number, took: (n: number) => void) => {
    const ctl = new AbortController(), stop = () => ctl.abort(all.signal.reason);
    all.signal.addEventListener("abort", stop, { once: true });
    if (all.signal.aborted) stop();
    let stall: ReturnType<typeof setTimeout> | undefined, recent = 0;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => ctl.abort(new Error(`download stalled (no data for ${Math.round(stallMs / 1000)}s)`)), stallMs); };
    const pace = end ? setInterval(() => {
      if (recent < slowRate * slowMs / 1000 && swaps > 0) { swaps--; ctl.abort(new Error("the connection was too slow")); }
      recent = 0;
    }, slowMs) : undefined;
    arm();
    try {
      const res = await fetch(url, { redirect: opts.follow ? "follow" : "error", signal: ctl.signal, keepalive: false, ...(end ? { headers: { Range: `bytes=${from}-${end - 1}` } } : {}) });
      if (end && res.status === 200) { ctl.abort(); throw new NoPieces(); }
      if (res.status !== (end ? 206 : 200) || !res.body) {
        const text = `download failed (${res.status})`;
        throw res.status === 429 || res.status >= 500 ? new Error(text) : new Refused(text);
      }
      if (end && res.headers.get("content-range") !== `bytes ${from}-${end - 1}/${size}`) throw new Refused("the server sent a different part of the file, or its build changed");
      let at = from;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        if (closed || ctl.signal.aborted) break;
        arm();
        if (end && at + chunk.length > end) throw new Refused("the server sent more than was asked for");
        for (let n = 0; n < chunk.length;) n += writeSync(fd, chunk, n, chunk.length - n, at + n);
        at += chunk.length; recent += chunk.length; took(chunk.length); count(chunk.length);
      }
      if (ctl.signal.aborted) throw ctl.signal.reason;
      if (end && at < end) throw new Error("the connection ended early");
    } catch (e) {
      throw ctl.signal.aborted && ctl.signal.reason instanceof Error && !(e instanceof NoPieces) ? ctl.signal.reason : e;
    } finally { clearTimeout(stall); clearInterval(pace); all.signal.removeEventListener("abort", stop); }
  };

  const fetchPiece = async (start: number, end: number) => {
    let at = start, failed = 0;
    while (at < end) {
      const before = at;
      try { await connect(at, end, (n) => { at += n; }); } catch (e) {
        if (all.signal.aborted || e instanceof Refused || e instanceof NoPieces) throw e;
        failed = at > before ? 0 : failed + 1;
        if (failed >= tries) throw e;
        await new Promise((r) => setTimeout(r, waitMs * 2 ** Math.min(failed, 4)));
      }
    }
  };

  try {
    try {
      if (!size) throw new NoPieces();
      let next = 0;
      const worker = async () => {
        while (next < size && !all.signal.aborted) { const start = next; next = Math.min(size, start + piece); await fetchPiece(start, next); }
      };
      let first: unknown;
      // The first failure ends the others; nothing may still be writing when the file is closed.
      await Promise.all(Array.from({ length: parallel }, () => worker().catch((e) => { first ??= e; all.abort(e); })));
      if (first) throw first;
    } catch (e) {
      if (!(e instanceof NoPieces)) throw e;
      if (size) { clearTimeout(total); return await whole(); }
      await connect(0, 0, () => {});
    }
    return got;
  } catch (e) {
    closed = true; closeSync(fd); rmSync(dest, { force: true });
    throw e;
  } finally { clearTimeout(total); if (!closed) { closed = true; closeSync(fd); } }

  /** The server does not serve parts of a file: start over on one connection. */
  async function whole() { closed = true; closeSync(fd); return downloadTo(url, dest, { ...opts, size: 0 }); }
}
