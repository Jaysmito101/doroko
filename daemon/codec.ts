import { deflateRaw, inflateRaw } from "node:zlib";
import type { Codec } from "../shared/rtcrpc.ts";

/** Compression of sealed messages to and from browsers. */
export const codec: Codec = {
  deflate: (b) => new Promise((res, rej) => deflateRaw(b, { level: b.length > 1 << 20 ? 1 : 6 }, (e, out) => e ? rej(e) : res(new Uint8Array(out.buffer, out.byteOffset, out.byteLength) as Uint8Array<ArrayBuffer>))),
  inflate: (b, max) => new Promise((res, rej) => inflateRaw(b, { maxOutputLength: max }, (e, out) => e ? rej(e) : res(new Uint8Array(out.buffer, out.byteOffset, out.byteLength) as Uint8Array<ArrayBuffer>))),
};
