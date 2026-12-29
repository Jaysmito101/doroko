import { config } from "./config.ts";

const restrictedFeatures = "microphone=(), geolocation=(), payment=(), usb=()";
export const dashboardPermissions = `camera=(self), ${restrictedFeatures}`;

// Any secure WebSocket: the owner of an account chooses the relays its browsers find their devices through (shared/meet.ts), and this
// server is not told which. What is sent there is sealed; the page still runs no code but its own.
export const SEC_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* wss: https://api.github.com; manifest-src 'self'; frame-src 'self'; " +
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": `camera=(), ${restrictedFeatures}`,
  ...(config.https ? { "Strict-Transport-Security": "max-age=63072000; includeSubDomains" } : {}),
};
export function respond(body: BodyInit | null, status = 200, extra: Record<string, string> = {}) {
  return new Response(body, { status, headers: { ...SEC_HEADERS, ...extra } });
}
/** A file, or the one part of it a `Range: bytes=from-to` header asks for (Bun answers with the whole file by itself). Other forms get the whole file. */
export function respondFile(req: Request, path: string, extra: Record<string, string> = {}) {
  const file = Bun.file(path), size = file.size, m = /^bytes=(\d{1,15})-(\d{0,15})$/.exec(req.headers.get("range") ?? ""), head = { ...extra, "Accept-Ranges": "bytes" };
  if (!m) return respond(file, 200, head);
  const from = Number(m[1]), to = Math.min(m[2] ? Number(m[2]) : size - 1, size - 1);
  if (from >= size) return respond(null, 416, { ...head, "Content-Range": `bytes */${size}` });
  if (to < from) return respond(file, 200, head);
  return respond(file.slice(from, to + 1), 206, { ...head, "Content-Range": `bytes ${from}-${to}/${size}` });
}
export const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  respond(JSON.stringify(data), status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra });
export const err = (status: number, msg: string, extra: Record<string, unknown> = {}) =>
  respond(JSON.stringify({ error: msg, ...extra }), status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
export async function readJson(req: Request, max = 64 * 1024): Promise<any | null> {
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json") || Number(req.headers.get("content-length") ?? 0) > max) return null;
  try { const body = await req.arrayBuffer(); return body.byteLength > max ? null : JSON.parse(new TextDecoder().decode(body)); } catch { return null; }
}
