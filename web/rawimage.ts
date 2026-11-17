import { rpc } from "./api.ts";

export type RawImage = { path?: string; mime: string; size: number; tooLarge: boolean; data: string };
const PIECES_MAX = 12; // 12 pieces of about 2 MB: a safety stop, the device also refuses files over 24 MB

/**
 * An image file from the device as base64. Small images arrive in one message; a larger one (a full-screen screenshot is often
 * 3 to 8 MB, more than one message may carry) is fetched piece by piece and joined here.
 */
export async function loadRawImage(devId: string, wsId: string, path: string): Promise<RawImage> {
  const first = await rpc<RawImage>(devId, "fs.raw", { ws: wsId, path });
  if (!first.tooLarge) return first;
  let data = "", got = 0, total = first.size;
  for (let i = 0; i < PIECES_MAX; i++) {
    const piece = await rpc<RawImage>(devId, "fs.raw", { ws: wsId, path, offset: got });
    if (piece.tooLarge) return { ...first, tooLarge: true };
    total = piece.size;
    data += piece.data;
    got += Math.floor((piece.data.length / 4) * 3) - (piece.data.endsWith("==") ? 2 : piece.data.endsWith("=") ? 1 : 0);
    if (got >= total) return { mime: first.mime, size: total, tooLarge: false, data };
    if (!piece.data) break;
  }
  return { ...first, tooLarge: true };
}
