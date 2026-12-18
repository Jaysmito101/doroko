import { agentPolicy } from "./policy.ts";

/**
 * Who is running an agent on this device, and where.
 *   - One agent per workspace: two agents editing the same folder would overwrite each other's files, fight over git's lock and build on
 *     each other's half-finished changes. Chats, single runs and continuous development all count.
 *   - Agents in different workspaces run side by side, up to the device's limit (`doroko policy set agents.max N`, default 3).
 */
const holders = new Map<string, { mode: string; ws: string }>();

export const MAX_AGENTS = 8;

export function claim(owner: string, mode: string, ws: string) {
  for (const [o, h] of holders) {
    if (o !== owner && h.ws === ws) throw new Error(`an agent is busy in this workspace (${h.mode} mode); wait for it to finish or stop it first`);
  }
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
