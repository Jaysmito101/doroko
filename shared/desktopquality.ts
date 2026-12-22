/**
 * Remote desktop quality: a ladder of presets, and the controller that moves along it as the viewer's connection allows.
 *
 * The browser measures what it actually receives (loss, frames per second) every couple of seconds and tells the device over a small
 * "ctl" data channel; the device re-encodes at the preset the controller picks. A person can also pin a preset. Everything here is pure
 * so both sides and the tests share it.
 */
export type Tier = { name: string; maxWidth: number; fps: number; kbps: number };

/** Best first. Widths keep the aspect ratio; kbps is the video bitrate cap. */
export const TIERS: readonly Tier[] = [
  { name: "High", maxWidth: 1920, fps: 30, kbps: 4500 },
  { name: "Good", maxWidth: 1600, fps: 30, kbps: 2800 },
  { name: "Medium", maxWidth: 1280, fps: 24, kbps: 1500 },
  { name: "Low", maxWidth: 960, fps: 15, kbps: 700 },
  { name: "Minimum", maxWidth: 640, fps: 10, kbps: 300 },
  { name: "Very low", maxWidth: 480, fps: 8, kbps: 150 },
  { name: "Ultra low", maxWidth: 360, fps: 5, kbps: 80 },
  { name: "Crawl", maxWidth: 320, fps: 2, kbps: 40 },   // a screen you can still follow over a very poor mobile link
];

/** What the browser measured over the last few seconds. */
export type Sample = { loss: number; fps: number; kbps: number };
export type Ctl =
  | { t: "quality"; level: "auto" | number }
  | { t: "stats"; loss: number; fps: number; kbps: number };
/** The device's answer: what is running now (shown to the person). */
export type CtlReply = { t: "quality"; tier: number; auto: boolean; encoder: string };

const finite = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

export function parseCtl(raw: unknown): Ctl | null {
  if (typeof raw !== "string" || raw.length > 300) return null;
  let m: any;
  try { m = JSON.parse(raw); } catch { return null; }
  if (m?.t === "quality" && (m.level === "auto" || (Number.isInteger(m.level) && m.level >= 0 && m.level < TIERS.length))) return { t: "quality", level: m.level };
  if (m?.t === "stats" && finite(m.loss, 0, 100) && finite(m.fps, 0, 240) && finite(m.kbps, 0, 1_000_000)) return { t: "stats", loss: m.loss, fps: m.fps, kbps: m.kbps };
  return null;
}
export function parseCtlReply(raw: unknown): CtlReply | null {
  if (typeof raw !== "string" || raw.length > 300) return null;
  try {
    const m = JSON.parse(raw);
    if (m?.t === "quality" && Number.isInteger(m.tier) && m.tier >= 0 && m.tier < TIERS.length && typeof m.auto === "boolean" && typeof m.encoder === "string")
      return { t: "quality", tier: m.tier, auto: m.auto, encoder: m.encoder.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 30) };
  } catch {}
  return null;
}

/** Why the device is ending the video (it says so on the control channel before closing), or null for any other message. */
export function parseCtlError(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 1200) return null;
  try {
    const m = JSON.parse(raw);
    return m?.t === "error" && typeof m.message === "string" ? m.message.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 500) : null;
  } catch { return null; }
}

const DOWN_AFTER = 2;  // consecutive bad samples before stepping down (one blip is not a trend)
const UP_AFTER = 8;     // consecutive good samples before trying one step up (~16 s at a sample every 2 s)
const MIN_HOLD_MS = 6_000;

/**
 * Auto mode: step down quickly when the connection struggles, step up slowly when it has been clean for a while, and wait longer
 * before going up again after each failed attempt (so a link that cannot carry the next preset does not flap).
 */
export class QualityController {
  tier: number;
  /** A pinned preset, or null for auto. */
  manual: number | null = null;
  private bad = 0;
  private good = 0;
  private lastSwitch = 0;
  private upAfter = UP_AFTER;
  private lastWasUp = false;

  constructor(start = 1) { this.tier = Math.min(TIERS.length - 1, Math.max(0, start)); }

  /** Pin a preset (a number) or return to auto. Returns the preset to run now. */
  set(level: "auto" | number, now = Date.now()): number {
    if (level === "auto") { this.manual = null; this.bad = this.good = 0; return this.tier; }
    this.manual = level; this.tier = level; this.bad = this.good = 0; this.lastSwitch = now; this.lastWasUp = false;
    return level;
  }

  /** A new measurement. Returns the preset to switch to, or null to stay. */
  feed(s: Sample, now = Date.now()): number | null {
    if (this.manual !== null) return null;
    const t = TIERS[this.tier]!;
    // at a handful of frames per second a 2 s measurement is only a few frames: judge those presets by loss alone
    const judgeFps = t.fps >= 10;
    const struggling = s.loss >= 4 || (judgeFps && s.fps < t.fps * 0.55);
    const clean = s.loss < 1 && (!judgeFps || s.fps >= t.fps * 0.85);
    if (struggling) { this.bad++; this.good = 0; } else if (clean) { this.good++; this.bad = 0; } else { this.bad = 0; }
    if (now - this.lastSwitch < MIN_HOLD_MS) return null;

    if (this.bad >= DOWN_AFTER || s.loss >= 15) {
      if (this.tier >= TIERS.length - 1) return null;
      // a failed climb: remember it, and wait longer next time
      if (this.lastWasUp) this.upAfter = Math.min(UP_AFTER * 8, this.upAfter * 2);
      return this.go(this.tier + (s.loss >= 15 ? 2 : 1), now, false);
    }
    if (this.good >= this.upAfter && this.tier > 0) return this.go(this.tier - 1, now, true);
    if (this.good >= this.upAfter * 2) this.upAfter = Math.max(UP_AFTER, this.upAfter / 2); // stable at the top of what works: forget old failures
    return null;
  }

  private go(next: number, now: number, up: boolean): number {
    this.tier = Math.min(TIERS.length - 1, Math.max(0, next));
    this.bad = this.good = 0; this.lastSwitch = now; this.lastWasUp = up;
    return this.tier;
  }
}
