/**
 * Structured operations/security log: one JSON object per line on stdout (what Frontrunner, systemd, Docker etc. capture).
 * Rules: never put secrets, tokens, passwords, cookies, request bodies or query strings in here; identify a failed sign-in by
 * the client address only (people type passwords into the username box). Fields are length-capped and control characters removed.
 */
export function slog(event: string, fields: Record<string, unknown> = {}) {
  const clean = (v: unknown): unknown => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 200) : v);
  const out: Record<string, unknown> = { ts: new Date().toISOString(), event };
  for (const [k, v] of Object.entries(fields)) out[k] = clean(v);
  console.log(JSON.stringify(out));
}
