import { MAX_PLAIN_BYTES, type Codec } from "../shared/rtcrpc.ts";

async function through(b: Uint8Array<ArrayBuffer>, ts: TransformStream<Uint8Array, Uint8Array>, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = new Blob([b]).stream().pipeThrough(ts).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { void reader.cancel().catch(() => {}); throw new Error("message too large"); }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
const streamsWork = (() => {
  try { new CompressionStream("deflate-raw"); new DecompressionStream("deflate-raw"); return true; } catch { return false; }
})();
/** Compression where the browser has it, or null. */
export const streamCodec: Codec | null = streamsWork ? {
  deflate: (b) => through(b, new CompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>, MAX_PLAIN_BYTES),
  inflate: (b, max) => through(b, new DecompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>, max),
} : null;
