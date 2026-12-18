/** Pure helpers for the remote browser viewer (web/browser.tsx): kept apart so they can be tested without a browser. */

export type FrameChunk = { f: number; i: number; n: number; d: string };

/** Puts the chunks of a frame back together. Only the newest frame matters: an older incomplete one is dropped when a newer one starts. */
export class FrameAssembler {
  private cur = -1;
  private parts: (Uint8Array | undefined)[] = [];
  private have = 0;
  add(c: FrameChunk): Uint8Array | null {
    if (!Number.isInteger(c.f) || !Number.isInteger(c.i) || !Number.isInteger(c.n) || c.n < 1 || c.n > 200 || c.i < 0 || c.i >= c.n || typeof c.d !== "string") return null;
    if (c.f < this.cur) return null;                                   // late chunk of a frame we have already moved past
    if (c.f > this.cur) { this.cur = c.f; this.parts = new Array(c.n); this.have = 0; }
    if (this.parts.length !== c.n || this.parts[c.i]) return null;
    let bytes: Uint8Array;
    try { bytes = Uint8Array.from(atob(c.d), (ch) => ch.charCodeAt(0)); } catch { return null; }
    this.parts[c.i] = bytes; this.have++;
    if (this.have < c.n) return null;
    const out = new Uint8Array(this.parts.reduce((n, p) => n + p!.length, 0));
    let at = 0; for (const p of this.parts) { out.set(p!, at); at += p!.length; }
    this.parts = []; this.have = 0;
    return out;
  }
}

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
