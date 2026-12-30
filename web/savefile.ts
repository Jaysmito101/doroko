import { rpc } from "./api.ts";

function randomHex16() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Save a workspace file via direct RPC (<= 8 KiB) or chunked upload (up to 2 MiB). */
export async function saveWorkspaceFile(
  devId: string,
  wsId: string,
  path: string,
  content: string | Uint8Array,
  opts: { createOnly?: boolean; expectedMtime?: number; force?: boolean } = {},
): Promise<{ path: string; size: number; mtimeMs: number }> {
  if (typeof content === "string" && content.length <= 8192) {
    return rpc<{ path: string; size: number; mtimeMs: number }>(devId, "fs.write", { ws: wsId, path, content, ...opts });
  }
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  if (bytes.length > 2 * 1024 * 1024) throw new Error("Files up to 2 MiB can be edited here");
  const encoded = toBase64(bytes);
  const chunkSize = 12 * 1024;
  const parts = Array.from({ length: Math.ceil(encoded.length / chunkSize) }, (_, i) => encoded.slice(i * chunkSize, (i + 1) * chunkSize));
  const upload = randomHex16();
  let next = 0;
  const worker = async () => {
    while (next < parts.length) {
      const seq = next++;
      await rpc(devId, "fs.write.upload", { ws: wsId, upload, seq, total: parts.length, data: parts[seq] });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, parts.length) }, worker));
  return rpc<{ path: string; size: number; mtimeMs: number }>(devId, "fs.write", { ws: wsId, path, upload, ...opts });
}
