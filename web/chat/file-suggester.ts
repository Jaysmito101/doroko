import { rpc } from "../api.ts";

/**
 * Files AND folders offered by the rich prompt composer, through the workspace's policy-checked search API.
 * A folder comes back with a trailing "/" so the composer can show it as one (the tag itself is the path without the slash).
 */
export const fileSuggester = (devId: string, wsId: string) => async (q: string): Promise<string[]> => {
  if (!q) {
    const { entries } = await rpc<{ entries: { name: string; type: string }[] }>(devId, "fs.tree", { ws: wsId, path: "" });
    return entries.filter((e) => e.type === "file" || e.type === "dir").sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir")).map((e) => (e.type === "dir" ? e.name + "/" : e.name)).slice(0, 8);
  }
  return (await rpc<{ results: string[] }>(devId, "fs.find", { ws: wsId, q, dirs: true, limit: 30 })).results;
};
