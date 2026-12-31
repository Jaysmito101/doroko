import { CONNECTORS } from "./agents.ts";
import { knownUsage } from "./agentusage.ts";
import { agentPolicy } from "./policy.ts";
import type { AgentUsageWindow } from "../shared/agentusage.ts";

/**
 * Tells an agent how much of its plan's limits is used, so it can plan its own work: whenever one of them passes another step (every 10%, or
 * what the owner set with `doroko policy set agents.usageEvery`), and when one that was nearly used up starts anew. It comes from what the
 * device knows already (agentusage.ts): nothing is asked for it, and nothing waits.
 *
 * Every conversation is told on its own, and once per step: with the next message, or in the middle of the work, beside the answer of a tool.
 */
const OLD = 45 * 60_000, NEARLY = 80;
const told = new Map<string, Map<string, number>>();
/** The session this conversation had is gone: the next one has heard nothing yet. */
export const forgetUsage = (owner: string) => { told.delete(owner); };

/** The last step passed. Near the end they are closer together, however far apart the owner wants them. */
export const stepOf = (used: number, every: number) => used >= 100 ? 100 : used >= 95 ? 95 : Math.max(used >= 90 ? 90 : 0, Math.floor(used / every) * every);

type Now = AgentUsageWindow & { used: number };
/** How they stand now: one that began anew since it was read is empty. */
const current = (windows: AgentUsageWindow[], now: number): Now[] => windows.map((w) => w.resetsAt && w.resetsAt <= now ? { label: w.label, usedPercent: 0, used: 0 } : { ...w, used: w.usedPercent });

/** How much of the fullest limit of this coding agent is used, as far as it is known. */
export function usedNow(agent: string, now = Date.now()): number {
  const u = knownUsage(agent);
  return u && now - u.checkedAt <= OLD ? Math.max(0, ...current(u.windows, now).map((w) => w.used)) : 0;
}

const HOUR = 3600_000;
/** How long the window is, by its name. */
const lengthOf = (label: string) => /week/i.test(label) ? 168 * HOUR : /\bdaily\b/i.test(label) ? 24 * HOUR : /session/i.test(label) ? 5 * HOUR : Number(/\b(\d+) hours?\b/i.exec(label)?.[1] ?? 0) * HOUR;
/** When it is used up if it goes on as it did since the window began; only when that is before it starts anew. */
export function usedUpAt(w: AgentUsageWindow, readAt: number): number | undefined {
  const length = lengthOf(w.label), gone = w.resetsAt ? length - (w.resetsAt - readAt) : 0;
  if (!length || w.usedPercent < 20 || w.usedPercent >= 100 || gone < length / 20 || gone > length) return;
  const at = readAt + gone * (100 - w.usedPercent) / w.usedPercent;
  return at < w.resetsAt! ? at : undefined;
}
const span = (ms: number) => { const m = Math.max(1, Math.round(ms / 60_000)); return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${Math.round(m / 1440)} days`; };
const clock = (at: number, now: number) => new Date(at).toLocaleString("en-GB", { hour: "2-digit", minute: "2-digit", ...(at - now > 20 * HOUR ? { weekday: "short", day: "numeric", month: "short" } : {}) });

function describe(w: Now, readAt: number, now: number) {
  const full = w.used ? usedUpAt(w, readAt) : undefined;
  return `${w.label} ${w.used}% used` + (w.used && w.resetsAt ? `, starts anew in ${span(w.resetsAt - now)} (${clock(w.resetsAt, now)})` : w.used && w.resetText ? `, resets ${w.resetText}` : "") + (full ? `; at the pace so far it is used up in about ${span(full - now)}` : "");
}

/** What to tell this conversation now; "" when nothing passed a step since it was last told. Asking counts as telling. */
export function usageNote(owner: string, agent: string, now = Date.now(), every = agentPolicy().usageEvery): string {
  if (!every) return "";
  const u = knownUsage(agent);
  if (!u?.windows.length || now - u.checkedAt > OLD) return "";
  const windows = current(u.windows, now), had = told.get(owner) ?? new Map<string, number>();
  const passed = windows.filter((w) => stepOf(w.used, every) > (had.get(w.label) ?? 0)), anew = windows.filter((w) => (had.get(w.label) ?? 0) >= NEARLY && w.used < 50);
  told.delete(owner); told.set(owner, new Map(windows.map((w) => [w.label, passed.includes(w) || w.used < (had.get(w.label) ?? 0) - 5 ? stepOf(w.used, every) : had.get(w.label) ?? 0])));
  if (told.size > 500) told.delete(told.keys().next().value!);
  if (!passed.length && !anew.length) return "";
  const most = Math.max(...windows.map((w) => w.used)), others = most < NEARLY ? [] : CONNECTORS.flatMap((c) => {
    const o = c.id === agent ? undefined : knownUsage(c.id);
    return o?.windows.length && now - o.checkedAt <= OLD ? [`${c.name}: ${current(o.windows, now).map((w) => `${w.label} ${w.used}%`).join(", ")}`] : [];
  });
  return `[Your plan's usage, from Doroko, as of ${now - u.checkedAt < 90_000 ? "now" : span(now - u.checkedAt) + " ago"}. ${windows.map((w) => describe(w, u.checkedAt, now)).join(". ")}. `
    + (most >= 95 ? "Hardly anything is left: bring the work to a state that can be left as it is, and say what is done and what remains. "
      : most >= NEARLY ? "Not much is left: do what matters most first, keep the work in a state that can be left, and leave out wide reads and helpers you can do without. "
      : anew.length ? "There is room again. " : "Plan the size and order of your work by it. ")
    + (others.length ? `Other coding agents on this device: ${others.join("; ")}. ` : "")
    + "Every conversation on this account uses the same limits. This is for you: mention it only when it changes what you do, and never cut corners on what was asked without saying so.]";
}
