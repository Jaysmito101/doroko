import { agentPolicy } from "./policy.ts";

/**
 * Who is running an agent on this device, and where. Any number of agents may work in the same workspace at once (chats, single runs and
 * continuous development alike); the only cap is the device owner's limit on how many run at once (`doroko policy set agents.max N`, default 3).
 */
const holders = new Map<string, { mode: string; ws: string }>();

export const MAX_AGENTS = 8;

export function claim(owner: string, mode: string, ws: string) {
  const max = agentPolicy().max;
  if (!holders.has(owner) && holders.size >= max) throw new Error(`too many agent runs in progress (this device runs at most ${max} at once)`);
  holders.set(owner, { mode, ws });
}

export function release(owner: string) { holders.delete(owner); }

/** What is running in this workspace, or (no workspace given) the first thing running anywhere: the shape the dashboard has always read. */
export function active(ws?: string) {
  for (const h of holders.values()) if (ws === undefined || h.ws === ws) return { mode: h.mode, ws: h.ws };
  return null;
}

/** Every running agent (for status and tests). */
export const all = () => [...holders.values()].map((h) => ({ ...h }));
