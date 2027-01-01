import type { Turn } from "../shared/agentchat.ts";

/**
 * A sense of time for everyone who reads a chat: what time it is now, and where it was quiet for long. Nothing is forgotten or hidden because of
 * it. Times of day are only in the clock: on every line they would cost more than they tell.
 */
const HOUR = 3600_000, DAY = 24 * HOUR;
/** From here on a silence is worth a word. */
export const QUIET_GAP = HOUR;
/** From here on it is worth a thought by somebody who knows the person. */
const LONG = 6 * HOUR;
const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
export function span(ms: number): string {
  const h = Math.round(ms / HOUR), d = Math.round(ms / DAY);
  return ms < HOUR ? many(Math.max(1, Math.round(ms / 60_000)), "minute") : h < 36 ? many(h, "hour") : d < 14 ? many(d, "day") : d < 60 ? many(Math.round(d / 7), "week") : d < 700 ? many(Math.round(d / 30.4), "month") : many(Math.round(d / 365), "year");
}
type Timed = Pick<Turn, "startedAt" | "endedAt" | "postedAt">;
const real = (at: number) => at > 1e12; // some imported ones have no time
const ended = (x: Timed) => x.postedAt ?? (x.endedAt || x.startedAt);

/** A line of its own between two messages with a long silence between them, or "". */
export function gapLine(a: Timed, b: Timed): string {
  const gap = b.startedAt - ended(a);
  return real(ended(a)) && gap >= QUIET_GAP ? `(${span(gap)} later)` : "";
}
export const dayLine = (at: number) => real(at) ? `(${new Date(at).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" })})` : "";

/** How long nobody had said anything here when the person wrote `asked`. 0: not long, or it is the first. */
export function quietBefore(turns: readonly Turn[], asked: Turn): number {
  let last = 0;
  for (const x of turns) if (x !== asked && !x.presence && !(x.quiet && !x.prompt) && x.via !== "compact" && x.state !== "running" && x.startedAt < asked.startedAt) last = Math.max(last, Math.min(ended(x), asked.startedAt));
  const gap = asked.startedAt - last;
  return real(last) && gap >= QUIET_GAP ? gap : 0;
}

/**
 * What an agent is told of the time. `quiet`: see quietBefore. `elsewhere`: how long before that message the person last wrote in another chat.
 * `known`: it is one of the person's agents, who have a history with them.
 */
export function clockNote(now: number, quiet = 0, { elsewhere, known }: { elsewhere?: number; known?: boolean } = {}): string {
  const at = new Date(now).toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const gap = quiet ? ` Before the person's latest message, nobody had written here for ${span(quiet)}${elsewhere !== undefined && elsewhere < quiet * 0.8 ? `; they wrote in another chat ${span(elsewhere)} before it, so they were not away` : ""}.` : "";
  const sense = known && quiet >= LONG ? " You remember all that came before, and you know how long ago it was. Answer what they say now first. Something from before may come up where it fits, as something from back then. What you make of the time between is up to you and how close you two are, but never make them feel guilty for it." : "";
  return `[It is ${at} (${Intl.DateTimeFormat().resolvedOptions().timeZone}).${gap}${sense}]\n\n`;
}
