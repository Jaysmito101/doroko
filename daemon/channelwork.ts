import { type ChannelWorkspace, type WorkspaceInfo, repoMatch, workspaceInfo } from "../shared/channel.ts";
import { claimed } from "./agentlock.ts";
import { look } from "./carry.ts";
import { get } from "./workspaces.ts";
import { ask, openChannel } from "./bridge/capabilities/peerutil.ts";

export async function inspectWorkspace(ws: string) {
  const w = get(ws);
  return { ...workspaceInfo(await look(w)), name: w.name, busy: claimed(ws) };
}

/** Inspect only the linked pairs. Do not let an offline device hide the others or expose Git ids to a model. */
export async function channelStatus(links: ChannelWorkspace[], self: string, inspect = async (w: ChannelWorkspace): Promise<WorkspaceInfo & { name: string }> =>
  w.dev === self ? inspectWorkspace(w.ws) : ask(await openChannel({ id: w.dev }), { op: "query", q: "workspaceInfo", ws: w.ws })) {
  const info = await Promise.all(links.map(async (w) => {
    try { return await inspect(w); } catch { return undefined; }
  }));
  return links.map((w, i) => {
    const here = info[i], link = { ...w, local: w.dev === self };
    if (!here) return { ...link, unavailable: true };
    const matches = links.flatMap(({ dev, ws }, j) => {
      const evidence = i !== j && repoMatch(here, info[j]);
      return evidence ? [{ dev, ws, evidence }] : [];
    });
    return { ...link, name: here.name, busy: here.busy, repo: here.repo, branch: here.branch, changes: here.changes, matches };
  });
}
