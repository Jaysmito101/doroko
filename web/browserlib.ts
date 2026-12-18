/** Pure helpers for the remote browser viewer (web/browser.tsx): kept apart so they can be tested without a browser. */

/** A point on the shown picture (CSS pixels from its top-left, and its size) -> a point on the remote page (its viewport is `vp` CSS pixels). */
export function toPage(x: number, y: number, shown: { w: number; h: number }, vp: { w: number; h: number }): { x: number; y: number } | null {
  if (shown.w <= 0 || shown.h <= 0 || vp.w <= 0 || vp.h <= 0) return null;
  return { x: Math.min(vp.w - 1, Math.max(0, Math.round((x / shown.w) * vp.w))), y: Math.min(vp.h - 1, Math.max(0, Math.round((y / shown.h) * vp.h))) };
}

/** The browser's modifier bitmask: 1 alt, 2 ctrl, 4 meta (command), 8 shift. */
export const modsOf = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

/** DOM wheel deltas are in pixels, lines or pages depending on the device: the page wants pixels. */
export function wheelPixels(e: { deltaX: number; deltaY: number; deltaMode: number }, pageHeight: number): { dx: number; dy: number } {
  const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(100, pageHeight) : 1;
  const c = (v: number) => Math.max(-2000, Math.min(2000, Math.round(v * k)));
  return { dx: c(e.deltaX), dy: c(e.deltaY) };
}

/**
 * A keyboard event as the message the device wants, or null when it should not be sent as a key (input method composition, or keys the
 * viewer keeps for itself: the dashboard's own shortcuts).
 */
export function keyMessage(e: { key: string; code: string; isComposing?: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, down: boolean) {
  if (e.isComposing || e.key === "Process" || e.key === "Dead" || e.key === "Unidentified") return null;
  if (!e.key || e.key.length > 32 || !/^[A-Za-z0-9]*$/.test(e.code)) return null;
  return { k: "key" as const, t: down ? ("down" as const) : ("up" as const), key: e.key, code: e.code, m: modsOf(e) };
}

/** Is this a tap (finger down and up in nearly the same place) rather than a drag? */
export const isTap = (dx: number, dy: number, ms: number) => Math.hypot(dx, dy) < 10 && ms < 500;
