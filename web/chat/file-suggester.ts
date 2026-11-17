import { rpc } from "../api.ts";

/** Files offered by the rich prompt composer through the workspace's policy-checked search API. */
export const fileSuggester = (devId: string, wsId: string) => async (q: string): Promise<string[]> => {
  if (!q) return (await rpc<{ entries: { name: string; type: string }[] }>(devId, "fs.tree", { ws: wsId, path: "" })).entries.filter((entry) => entry.type === "file").map((entry) => entry.name).slice(0, 8);
  return (await rpc<{ results: string[] }>(devId, "fs.find", { ws: wsId, q })).results;
};
