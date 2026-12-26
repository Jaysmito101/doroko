import { agentPolicy } from "./policy.ts";

/**
 * Who is running an agent on this device, and where. Any number of agents may work in the same workspace at once (chats, single runs and
 * continuous development alike); the only cap is the device owner's limit on how many run at once (`doroko policy set agents.max N`, default 3).
 */
const holders = new Map<string, { mode: string; ws: string; /** Only waiting for a helper, which counts instead. */ paused?: boolean }>();

export const MAX_AGENTS = 8;
const working = () => [...holders.values()].filter((h) => !h.paused);
export const full = () => working().length >= agentPolicy().max;

export function claim(owner: string, mode: string, ws: string) {
  if (!holders.has(owner) && full()) throw new Error(`too many agent runs in progress (this device runs at most ${agentPolicy().max} at once)`);
  holders.set(owner, { mode, ws });
}

export function release(owner: string) { holders.delete(owner); }
export function pause(owner: string, on: boolean) { const h = holders.get(owner); if (h) h.paused = on; }

/** What is running in this workspace, or (no workspace given) the first thing running anywhere: the shape the dashboard has always read. */
export function active(ws?: string) {
  for (const h of holders.values()) if (ws === undefined || h.ws === ws) return { mode: h.mode, ws: h.ws };
  return null;
}

/** Every agent at work (for status and tests). */
export const all = () => working().map(({ mode, ws }) => ({ mode, ws }));
