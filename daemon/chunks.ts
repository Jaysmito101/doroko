/**
 * Content larger than one dashboard request (16 KiB) arrives in base64 chunks of up to 12 KiB, in any order and possibly retried.
 * A store keeps a few uploads for five minutes, refuses a chunk that differs from an earlier copy, and hands out the bytes once.
 */
export class ChunkStore {
  private pending = new Map<string, { total: number; parts: Map<number, string>; bytes: number; at: number }>();
  private ready = new Map<string, { bytes: Buffer; at: number }>();
  constructor(private what: string, private maxBytes: number, private maxChunks: number, private maxUploads = 4) {}

  private prune(now: number) {
    for (const [key, value] of this.pending) if (now - value.at > 5 * 60_000) this.pending.delete(key);
    for (const [key, value] of this.ready) if (now - value.at > 5 * 60_000) this.ready.delete(key);
  }

  add(id: string, seq: number, total: number, data: string) {
    if (!/^[0-9a-f]{16}$/.test(id) || !Number.isInteger(seq) || !Number.isInteger(total) || total < 1 || total > this.maxChunks || seq < 0 || seq >= total
      || data.length > 12 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error(`invalid ${this.what} chunk`);
    const now = Date.now();
    this.prune(now);
    let entry = this.pending.get(id);
    if (!entry) {
      if (this.pending.size >= this.maxUploads) throw new Error(`too many ${this.what} uploads in progress`);
      entry = { total, parts: new Map(), bytes: 0, at: now }; this.pending.set(id, entry);
    }
    if (entry.total !== total) throw new Error(`${this.what} chunk count changed`);
    entry.at = now;
    const prior = entry.parts.get(seq);
    if (prior !== undefined && prior !== data) throw new Error(`${this.what} chunk does not match its earlier copy`);
    if (prior === undefined) { entry.parts.set(seq, data); entry.bytes += data.length; }
    if (entry.bytes > Math.ceil(this.maxBytes * 4 / 3) + 4) { this.pending.delete(id); throw new Error(`${this.what} is larger than ${Math.round(this.maxBytes / 1024 / 1024)} MiB`); }
    if (entry.parts.size !== total) return { done: false };
    const encoded = Array.from({ length: total }, (_, index) => entry!.parts.get(index) ?? "").join("");
    this.pending.delete(id);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > this.maxBytes) throw new Error(`${this.what} is larger than ${Math.round(this.maxBytes / 1024 / 1024)} MiB`);
    if (this.ready.size >= this.maxUploads) { const oldest = [...this.ready.entries()].sort((a, b) => a[1].at - b[1].at)[0]; if (oldest) this.ready.delete(oldest[0]); }
    this.ready.set(id, { bytes, at: now });
    return { done: true };
  }

  /** The finished upload's bytes, once: a second take fails. */
  take(id: string): Buffer {
    const entry = this.ready.get(id);
    this.ready.delete(id);
    if (!entry || Date.now() - entry.at > 5 * 60_000) throw new Error(`the ${this.what} upload is missing or expired; try again`);
    return entry.bytes;
  }
}
