import { sep } from "node:path";
import { get } from "./workspaces.ts";
import { agentPolicy } from "./policy.ts";

/**
 * Track running agents and claims on a workspace. A "channel" claim only bars other channel work: the person's own agents run beside it.
 * An "all" claim (files being moved in, for a moment) bars everything.
 */
export type Scope = "channel" | "all";
type Holder = { mode: string; ws: string; root?: string; scope?: Scope; /** Only waiting for a helper, which counts instead. */ paused?: boolean };
const holders = new Map<string, Holder>();

const working = () => [...holders.values()].filter((h) => !h.paused);
/** Only when the person set a limit (`agents.max`). */
export const full = () => { const { max } = agentPolicy(); return max > 0 && working().length >= max; };

function rootOf(ws: string) {
  try {
    const { path } = get(ws);
    return process.platform === "win32" ? path.toLowerCase() : path;
  } catch { return undefined; }
}

const overlaps = (h: Holder, ws: string, root?: string) =>
  h.ws === ws || !!root && !!h.root && (root === h.root || root.startsWith(h.root + sep) || h.root.startsWith(root + sep));

export function claim(owner: string, mode: string, ws: string, scope?: Scope) {
  const root = rootOf(ws);
  for (const [id, held] of holders) {
    const bars = scope === "all" || held.scope === "all" || scope === "channel" && held.scope === "channel";
    if (id !== owner && bars && overlaps(held, ws, root)) throw new Error("workspace is busy with another agent");
  }
  if (!holders.has(owner) && full()) throw new Error(`too many agent runs in progress (this device runs at most ${agentPolicy().max} at once)`);
  holders.set(owner, { mode, ws, root, scope });
}

export function release(owner: string) { holders.delete(owner); }
export function pause(owner: string, on: boolean) { const h = holders.get(owner); if (h) h.paused = on; }

/** Does channel work have to wait for this workspace? */
export function claimed(ws: string) {
  const root = rootOf(ws);
  return [...holders.values()].some((h) => !!h.scope && overlaps(h, ws, root));
}

/** What is running in this workspace, or (no workspace given) the first thing running anywhere: the shape the dashboard has always read. */
export function active(ws?: string) {
  for (const h of holders.values()) if (ws === undefined || h.ws === ws) return { mode: h.mode, ws: h.ws };
  return null;
}

/** Every agent at work (for status and tests). */
export const all = () => working().map(({ mode, ws }) => ({ mode, ws }));
