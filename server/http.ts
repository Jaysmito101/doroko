import { config } from "./config.ts";

const restrictedFeatures = "microphone=(), geolocation=(), payment=(), usb=()";
export const dashboardPermissions = `camera=(self), ${restrictedFeatures}`;

export const SEC_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:* https://api.github.com; manifest-src 'self'; frame-src 'self'; " +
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
export const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  respond(JSON.stringify(data), status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra });
export const err = (status: number, msg: string, extra: Record<string, unknown> = {}) =>
  respond(JSON.stringify({ error: msg, ...extra }), status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
export async function readJson(req: Request): Promise<any | null> {
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return null;
  try { return await req.json(); } catch { return null; }
}
