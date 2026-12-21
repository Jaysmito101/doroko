import { LIMITS } from "../../shared/agentchat.ts";
import { rpc } from "../api.ts";

export const MAX_IMAGES = LIMITS.images;
const OK = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_SIDE = 1568; // larger than this adds cost and no information for a model

export type Picked = { blob: Blob; url: string; name: string };

// Data URLs, not blob: URLs: the page's content security policy only allows images from this origin and data:, and loosening it for
// previews would weaken it for everything.
const dataUrl = (b: Blob) => new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(new Error("could not read that file")); r.readAsDataURL(b); });
const load = (url: string) => new Promise<HTMLImageElement>((res, rej) => {
  const im = new Image();
  im.onload = () => res(im);
  im.onerror = () => rej(new Error("that file is not an image the browser can read"));
  im.src = url;
});

/** Make a pasted/dropped/chosen file small enough to send: right type, longest side ≤ 1568px, ≤ the daemon's size limit. */
export async function prepareImage(file: File): Promise<Picked> {
  if (!OK.has(file.type)) throw new Error("only png, jpeg, gif and webp images can be attached");
  const src = await dataUrl(file);
  const im = await load(src);
  const longest = Math.max(im.naturalWidth, im.naturalHeight);
  const name = file.name && file.name !== "image.png" ? file.name.slice(0, 60) : "pasted image";
  if (longest <= MAX_SIDE && file.size <= LIMITS.imageBytes) return { blob: file, url: src, name };
  const k = Math.min(1, MAX_SIDE / longest);
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(im.naturalWidth * k)); c.height = Math.max(1, Math.round(im.naturalHeight * k));
  c.getContext("2d")!.drawImage(im, 0, 0, c.width, c.height);
  const toBlob = (type: string, q?: number) => new Promise<Blob | null>((r) => c.toBlob(r, type, q));
  let blob = file.type === "image/png" ? await toBlob("image/png") : null;
  for (let q = 0.9; (!blob || blob.size > LIMITS.imageBytes) && q > 0.3; q -= 0.15) blob = await toBlob("image/jpeg", q);
  if (!blob || blob.size > LIMITS.imageBytes) throw new Error("that image is too large even after shrinking it");
  return { blob, url: await dataUrl(blob), name };
}

const hex16 = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (bytes: Uint8Array) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };

/** Send an image to the device in small pieces (requests are capped at 16 KB) and get back the id to attach to a message. */
export async function uploadImage(devId: string, blob: Blob): Promise<string> {
  return uploadImageData(devId, b64(new Uint8Array(await blob.arrayBuffer())));
}

/** The same, for an image already in base64 (copying one between devices). The daemon checks the bytes again either way. */
export async function uploadImageData(devId: string, data: string, id = hex16()): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i < data.length; i += LIMITS.chunkBytes) parts.push(data.slice(i, i + LIMITS.chunkBytes));
  let next = 0;
  const worker = async () => { while (next < parts.length) { const seq = next++; await rpc(devId, "chat.upload", { upload: id, seq, total: parts.length, data: parts[seq] }); } };
  // The chunks may arrive in any order; the daemon finishes the image when the last one is in.
  await Promise.all(Array.from({ length: Math.min(4, parts.length) }, worker));
  return id;
}
