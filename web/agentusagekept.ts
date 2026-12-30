import { useEffect, useReducer } from "preact/hooks";
import { type AgentUsage, USAGE_EVERY } from "../shared/agentusage.ts";
import { REFRESH_EVENT, rpc } from "./api.ts";
import { readCachedSchedule, writeCachedSchedule } from "./chats-cache.ts";

/**
 * What the coding agents on each device say about their limits and accounts, as this browser last heard it: shown at once, also for a
 * device that is away. Encrypted at rest and gone at sign-out, like the browser's other copies. The devices keep theirs fresh themselves
 * (daemon/agentusage.ts), so asking one costs next to nothing; `refresh` makes every online device look again now.
 */
type Known = { list?: AgentUsage[]; busy: boolean; error: string };
type Dev = { id: string; online: boolean };
const NONE: Known = { busy: false, error: "" }, LOOK = 60_000, SOON = 10_000;
const known = new Map<string, Known>(), readBack = new Set<string>(), watching = new Set<() => void>();
const copy = (dev: string) => "@usage:" + dev;
const set = (dev: string, k: Partial<Known>) => { known.set(dev, { ...(known.get(dev) ?? NONE), ...k }); watching.forEach((f) => f()); };

async function remember(dev: string) {
  if (readBack.has(dev)) return;
  readBack.add(dev);
  const c = await readCachedSchedule<AgentUsage[]>(copy(dev));
  if (Array.isArray(c?.value) && !known.get(dev)?.list) set(dev, { list: c.value });
}
async function ask(dev: string, refresh: boolean) {
  if (known.get(dev)?.busy) return;
  set(dev, { busy: true });
  try {
    const list = await rpc<AgentUsage[]>(dev, "agents.usage", refresh ? { refresh } : {});
    set(dev, { list, busy: false, error: "" });
    void writeCachedSchedule(copy(dev), list);
  } catch (e) {
    const message = (e as Error).message;
    set(dev, { busy: false, error: /invalid request|unknown method/i.test(message) ? "Update this device's daemon to check usage." : message });
  }
}

export function useAgentUsage(devs: Dev[]) {
  const [, redraw] = useReducer((n: number, _: void) => n + 1, 0);
  const key = devs.map((d) => d.id + (d.online ? "+" : "-")).join(" "), online = devs.filter((d) => d.online).map((d) => d.id);
  const refresh = () => Promise.all(online.map((d) => ask(d, true)));
  useEffect(() => { const f = () => redraw(); watching.add(f); return () => { watching.delete(f); }; }, []);
  useEffect(() => {
    for (const d of devs) void remember(d.id);
    const look = () => { if (!document.hidden) for (const d of online) void ask(d, false); };
    look();
    // a device whose answer was old is looking again right now: fetch that too
    const soon = setTimeout(() => { for (const d of online) if (known.get(d)?.list?.some((u) => u.installed && Date.now() - u.checkedAt > USAGE_EVERY)) void ask(d, false); }, SOON);
    const timer = setInterval(look, LOOK), all = () => void refresh();
    addEventListener(REFRESH_EVENT, all);
    return () => { clearTimeout(soon); clearInterval(timer); removeEventListener(REFRESH_EVENT, all); };
  }, [key]);
  return { of: (dev: string): Known => known.get(dev) ?? NONE, busy: online.some((d) => known.get(d)?.busy), refresh };
}

export type UsageGroup = { usage: AgentUsage; on: { dev: string; checkedAt: number }[] };
/** One entry per account: a plan used on two devices has one set of limits, and the latest reading of it counts. */
export function byAccount(devs: { id: string; list?: AgentUsage[] }[]): UsageGroup[] {
  const groups = new Map<string, UsageGroup>();
  for (const { id, list } of devs) for (const u of list ?? []) {
    if (!u.installed) continue;
    const key = u.account?.key ? `${u.id} ${u.account.key}` : `${u.id} on ${id}`, g = groups.get(key), on = { dev: id, checkedAt: u.checkedAt };
    if (!g) groups.set(key, { usage: u, on: [on] });
    else { g.on.push(on); if (u.checkedAt > g.usage.checkedAt) g.usage = u; }
  }
  const order = ["claude-code", "codex", "antigravity", "opencode"], at = (g: UsageGroup) => (order.indexOf(g.usage.id) + 1 || 9) + (g.usage.kind === "error" ? 10 : 0);
  return [...groups.values()].sort((a, b) => at(a) - at(b));
}
