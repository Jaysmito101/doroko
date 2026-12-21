import { useEffect, useState } from "preact/hooks";
import { rpc } from "../api.ts";
import { Icon } from "../icons.tsx";
import { href } from "../router.ts";

type Label = { name: string; path: string; branch?: string };
const cache = new Map<string, { at: number; v: Label }>();
const FRESH_MS = 30_000;

/** The conversation's workspace for the message box: repository and branch, or the folder (its full path on hover). */
function useWorkspaceLabel(devId: string, wsId: string): Label | null {
  const key = `${devId}:${wsId}`;
  const [v, setV] = useState<Label | null>(() => cache.get(key)?.v ?? null);
  useEffect(() => {
    let alive = true;
    const hit = cache.get(key);
    setV(hit?.v ?? null);
    if (hit && Date.now() - hit.at < FRESH_MS) return;
    void (async () => {
      try {
        const w = (await rpc<{ id: string; name: string; path: string; isGit: boolean }[]>(devId, "ws.list")).find((x) => x.id === wsId);
        if (!w) return;
        let branch: string | undefined;
        if (w.isGit) {
          const s = await rpc<{ branch: string; oid: string }>(devId, "git.status", { ws: wsId }).catch(() => null);
          if (s) branch = s.branch === "(detached)" ? `detached @ ${s.oid.slice(0, 7)}` : s.branch;
        }
        const label = { name: w.name, path: w.path, ...(branch ? { branch } : {}) };
        cache.set(key, { at: Date.now(), v: label });
        if (alive) setV(label);
      } catch { /* offline: no chip */ }
    })();
    return () => { alive = false; };
  }, [key]);
  return v;
}

export function WorkspaceChip({ devId, wsId }: { devId: string; wsId: string }) {
  const l = useWorkspaceLabel(devId, wsId);
  if (!l) return null;
  return (
    <a class="model-chip ws-chip" href={href(["d", devId, "w", wsId, l.branch ? "git" : "files"], l.branch ? { g: "branches" } : {})}
      title={l.branch ? `${l.name} on ${l.branch} · ${l.path}` : l.path}>
      <Icon name={l.branch ? "branch" : "folder"} size={13} />
      <span class="truncate">{l.name}{l.branch && <span class="faint"> · {l.branch}</span>}</span>
    </a>
  );
}
