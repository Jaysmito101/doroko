import { rpc } from "./api.ts";

export type RawImage = { path?: string; mime: string; size: number; tooLarge: boolean; data: string };
export type ChatMedia = { kind: "image" | "video" | "document"; mime: string; size: number; tooLarge: boolean; url: string; /** A document's own bytes, to read it here. */ bytes?: Uint8Array; revoke: () => void };

const PIECES_MAX = 12; // 12 pieces of about 2 MB: a safety stop, the device also refuses files over 24 MB

const b64Bytes = (b64: string) =>
  Math.floor((b64.length / 4) * 3) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

async function fetchChunked<T extends { mime: string; size: number; tooLarge: boolean; data: string }>(
  fetchPiece: (offset?: number) => Promise<T>,
): Promise<T & { joined: string }> {
  const first = await fetchPiece();
  if (!first.tooLarge) return { ...first, joined: first.data };
  let joined = "", got = 0, total = first.size;
  for (let i = 0; i < PIECES_MAX; i++) {
    const piece = await fetchPiece(got);
    if (piece.tooLarge) return { ...first, tooLarge: true, joined: "" };
    total = piece.size;
    joined += piece.data;
    got += b64Bytes(piece.data);
    if (got >= total) return { ...first, size: total, tooLarge: false, joined };
    if (!piece.data) break;
  }
  return { ...first, tooLarge: true, joined: "" };
}

/**
 * An image file from the device as base64. Small images arrive in one message; a larger one (a full-screen screenshot is often
 * 3 to 8 MB, more than one message may carry) is fetched piece by piece and joined here.
 */
export async function loadRawImage(devId: string, wsId: string, path: string): Promise<RawImage> {
  const res = await fetchChunked((offset) => rpc<RawImage>(devId, "fs.raw", offset === undefined ? { ws: wsId, path } : { ws: wsId, path, offset }));
  return { ...(res.path ? { path: res.path } : {}), mime: res.mime, size: res.size, tooLarge: res.tooLarge, data: res.joined };
}

/**
 * Load a media block attached to an agent reply (`chat.media`), assembling chunks cleanly.
 * Videos (and large downloads) become Blob object URLs so `<video>` streams & seeks locally; call `revoke()` on unmount.
 */
export async function loadChatMedia(devId: string, id: string): Promise<ChatMedia> {
  const res = await fetchChunked<{ kind: "image" | "video" | "document"; mime: string; size: number; tooLarge: boolean; data: string }>(
    (offset) => rpc(devId, "chat.media", offset === undefined ? { id } : { id, offset }),
  );
  if (res.tooLarge || !res.joined) {
    return { kind: res.kind, mime: res.mime, size: res.size, tooLarge: true, url: "", revoke: () => {} };
  }
  if (res.kind === "image") {
    return { kind: "image", mime: res.mime, size: res.size, tooLarge: false, url: `data:${res.mime};base64,${res.joined}`, revoke: () => {} };
  }
  const bin = atob(res.joined);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: res.mime }));
  return { kind: res.kind, mime: res.mime, size: res.size, tooLarge: false, url, ...(res.kind === "document" ? { bytes } : {}), revoke: () => URL.revokeObjectURL(url) };
}
