import type { Thread, Turn } from "../shared/agentchat.ts";
import type { AgentUsageWindow } from "../shared/agentusage.ts";

type Wait = NonNullable<Thread["limitWait"]>;
const DAY = 86_400_000;
export const CHECK_INTERVAL = 5 * 60_000;

// A CLI clock is in the device's zone or the named zone in the error. Anchor it to the
// failure, even when the person enables the option hours later or the daemon restarts.
export function resetTime(message: string, ended: number): number | undefined {
  const relative = /(?:resets?|try again|retry)\s+in\s+(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/i.exec(message);
  if (relative) {
    const scale = { d: DAY, h: 3600_000, m: 60_000, s: 1000 }[relative[2]![0]!.toLowerCase()]!;
    return ended + Number(relative[1]) * scale;
  }
  const match = /(?:resets?|try again|retry)\s+(?:at\s+|on\s+)?(?:([a-z]{3,9})\s+(\d{1,2})(?:,\s*(\d{4}))?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b(?:\s*\(([^)]+)\))?/i.exec(message);
  if (!match) return;
  const [, month, day, year, hour, minute, period, timeZone] = match;
  const rawHour = Number(hour);
  if ((!minute && !period) || Number(minute) > 59 || (period ? rawHour < 1 || rawHour > 12 : rawHour > 23)) return;
  const h = period ? rawHour % 12 + (period.toLowerCase() === "pm" ? 12 : 0) : rawHour;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23", minute: "numeric" });
    const wall = (ms: number) => {
      const p = Object.fromEntries(fmt.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
      return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!);
    };
    const here = new Date(wall(ended));
    const target = month ? new Date(month + " " + day + ", " + (year ?? here.getUTCFullYear()) + " GMT") : new Date(here);
    target.setUTCHours(h, Number(minute ?? 0));
    if (target < here && !year) {
      if (month) target.setUTCFullYear(target.getUTCFullYear() + 1);
      else target.setUTCDate(target.getUTCDate() + 1);
    }
    // Re-evaluate the offset at the target in case daylight saving changed.
    let at = target.getTime();
    for (let i = 0; i < 2; i++) at += target.getTime() - wall(at);
    if (wall(at) === target.getTime()) return at;
  } catch { /* unrecognised zone or date: consult the CLI's usage report */ }
}

// Only a terminal provider error can schedule work. Tool output, assistant prose, a
// spending cap and a stopped or imported reply must never start another agent.
export function limitWait(turn: Turn): Wait | undefined {
  if (turn.state !== "error" || turn.imported || turn.undone || turn.job || turn.guest || turn.via === "round" && !turn.participating || turn.via === "compact") return;
  const last = turn.blocks.at(-1);
  if (last?.k !== "error") return;
  const hitLimit = /\b(?:hit|reached|exceeded)\s+(?:your |the |a )?(?:\d+[- ]hour|claude(?: ai)?|usage|session|weekly|daily|rate|plan) limit\b/i;
  const quota = /\busage[_ ]limit.{0,60}(?:reset|reached|exceeded|try again)|hit your limit\b.{0,15}resets|rate[_ -]?limit(?:ed|[_ -]?(?:error|exceeded|reached))|too many requests|quota (?:exceeded|exhausted)/i;
  if (!turn.limitResetAt && !hitLimit.test(last.text) && !quota.test(last.text)) return;
  const at = turn.limitResetAt ?? resetTime(last.text, turn.endedAt);
  return at && at >= turn.endedAt - 60_000 && at <= turn.endedAt + 32 * DAY
    ? { turn: turn.id, kind: "reset", at: Math.max(at + 5_000, turn.endedAt + (turn.via === "resume" ? CHECK_INTERVAL : 1000)) }
    : { turn: turn.id, kind: "check", at: turn.endedAt };
}

/** So often in a row work is taken up again after a limit. */
export const LIMIT_TRIES = 12;
/** When to try again. Without a time in the error it is tried ever less often. */
export const againAt = (wait: Wait, tries: number, now: number) => wait.kind === "reset" ? Math.max(wait.at, now + 1000) : now + Math.min(120, 15 * 2 ** tries) * 60_000;

/** No time in the error. Check only this agent and wait out all exhausted windows. */
export function nextCheck(windows: AgentUsageWindow[], turn: Turn, now: number): Wait | undefined {
  const full = windows.filter((w) => w.usedPercent >= 100);
  if (!full.length && now >= turn.endedAt + CHECK_INTERVAL) return;
  const resets = full.map((w) => w.resetsAt ?? resetTime("resets " + (w.resetText ?? ""), now));
  const at = Math.max(0, ...resets.filter((r): r is number => !!r && r > now && r <= now + 32 * DAY));
  return { turn: turn.id, kind: "check", at: at ? at + 5000 : now + CHECK_INTERVAL };
}
