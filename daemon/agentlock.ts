import { sep } from "node:path";
import { get } from "./workspaces.ts";
import { agentPolicy } from "./policy.ts";

/**
 * Track running agents and exclusive channel work. An exclusive claim bars other agents in the workspace.
 */
const holders = new Map<string, { mode: string; ws: string; root?: string; exclusive?: boolean; /** Only waiting for a helper, which counts instead. */ paused?: boolean }>();

export const MAX_AGENTS = 8;
const working = () => [...holders.values()].filter((h) => !h.paused);
export const full = () => working().length >= agentPolicy().max;

function rootOf(ws: string) {
  try {
    const { path } = get(ws);
    return process.platform === "win32" ? path.toLowerCase() : path;
  } catch { return undefined; }
}

export function claim(owner: string, mode: string, ws: string, exclusive = false) {
  const root = rootOf(ws);
  for (const [id, held] of holders) {
    if (id === owner || !(exclusive || held.exclusive)) continue;
    const overlaps = root && held.root && (root === held.root || root.startsWith(held.root + sep) || held.root.startsWith(root + sep));
    if (held.ws === ws || overlaps) throw new Error("workspace is busy with another agent");
  }
  if (!holders.has(owner) && full()) throw new Error(`too many agent runs in progress (this device runs at most ${agentPolicy().max} at once)`);
  holders.set(owner, { mode, ws, root, exclusive });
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
