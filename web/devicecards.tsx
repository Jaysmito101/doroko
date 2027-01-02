import { useEffect, useState } from "preact/hooks";
import type { AgentUsage } from "../shared/agentusage.ts";
import { UsageDetails, UsageWindows } from "./agentusage.tsx";
import { rpc, toast } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { Menu } from "./menu.tsx";
import { href } from "./router.ts";
import { WorkspaceStoragePanel } from "./storage.tsx";
import { Badge, Card, IconButton, Item, Sheet } from "./ui.tsx";

/** What a device's page is made of: a card for each workspace and each agent, and tiles for the rest. */
export type Ws = { id: string; name: string; path: string; isGit: boolean; state?: string };
type WsStatus = { branch: string; ahead: number; behind: number; entries: unknown[] };
/** As last seen, so that coming back to the page shows it at once and in the same order. */
const last = new Map<string, WsStatus>();

/** Branch and changes of each workspace, asked for one after the other so the daemon is never flooded. `all` once each was asked. */
function useStatuses(devId: string, list: Ws[]) {
  const key = list.filter((w) => w.isGit && !w.state).map((w) => w.id).join(" "), [done, setDone] = useState(""), [, redraw] = useState(0);
  useEffect(() => {
    let dead = false;
    void (async () => {
      for (const id of key.split(" ").filter(Boolean)) {
        try { const s = await rpc<WsStatus>(devId, "git.status", { ws: id }); if (dead) return; last.set(devId + id, s); redraw((n) => n + 1); } catch { if (dead) return; }
      }
      setDone(key);
    })();
    return () => { dead = true; };
  }, [devId, key]);
  return { of: (w: Ws) => w.isGit ? last.get(devId + w.id) : undefined, all: done === key || key.split(" ").every((id) => !id || last.has(devId + id)) };
}
const open = (s?: WsStatus) => !!s && (s.entries.length > 0 || s.ahead > 0 || s.behind > 0);

/** Those with something to commit, push or pull come first, once that is known of all: cards do not jump about one by one. */
export function WorkspaceCards({ devId, list, onRemove }: { devId: string; list: Ws[]; onRemove: (w: Ws) => void }) {
  const st = useStatuses(devId, list), sorted = st.all ? [...list].sort((a, b) => Number(open(st.of(b))) - Number(open(st.of(a)))) : list;
  return <div class="dev-grid dev-scroll" role="region" aria-label="Workspaces" tabIndex={0}>{sorted.map((w) => <WorkspaceCard key={w.id} devId={devId} w={w} st={st.of(w)} onRemove={onRemove} />)}</div>;
}

function WorkspaceCard({ devId, w, st, onRemove }: { devId: string; w: Ws; st?: WsStatus; onRemove: (w: Ws) => void }) {
  const [storage, setStorage] = useState(false), to = (...tab: string[]) => href(["d", devId, "w", w.id, ...tab]);
  const copyPath = () => navigator.clipboard.writeText(w.path).then(() => toast("Path copied"), () => toast("Could not copy the path", true));
  return <Card class="dev-card">
    <div class="dev-card-head">
      {w.state ? <b class="truncate">{w.name}</b> : <a class="card-title truncate grow" href={to("files")} title={w.name}>{w.name}</a>}
      {!w.state && <Menu label={`More for ${w.name}`} title={w.name} items={[
        { icon: "drive", label: "Storage", hint: "See what it takes and free up space", onClick: () => setStorage(true) },
        { icon: "copy", label: "Copy path", onClick: () => void copyPath() },
        { icon: "trash", label: "Remove from Doroko", hint: "The files stay on the device", danger: true, onClick: () => onRemove(w) },
      ]} />}
    </div>
    <span class="faint xs truncate" title={w.path}>{w.path}</span>
    {w.state ? <span class="faint small">{w.state === "cloning" ? "Cloning…" : w.state}</span> : <>
      <div class="dev-card-state">
        <span class="dev-branch faint xs"><Icon name={w.isGit ? "branch" : "folder"} size={14} /><span class="mono truncate" title={st?.branch}>{!w.isGit ? "No Git" : !st ? "…" : st.branch === "(detached)" ? "detached" : st.branch}</span></span>
        {st && st.behind > 0 && <Badge tone="accent">↓{st.behind} to pull</Badge>}
        {st && st.ahead > 0 && <Badge tone="accent">↑{st.ahead} to push</Badge>}
        {st && st.entries.length > 0 && <Badge tone="warn">{st.entries.length} change{st.entries.length === 1 ? "" : "s"}</Badge>}
        {st && !open(st) && <span class="faint xs">Clean</span>}
      </div>
      <div class="dev-card-go">
        <a class="btn btn-sm" href={to("agent")}><Icon name="agent" size={16} />Chat</a>
        <a class="btn btn-sm" href={to("files")}><Icon name="file" size={16} />Files</a>
        {w.isGit && <a class="btn btn-sm" href={to("git")}><Icon name="branch" size={16} />Git</a>}
      </div>
    </>}
    {storage && <Sheet title={`Storage of ${w.name}`} onClose={() => setStorage(false)} large scrollable><WorkspaceStoragePanel devId={devId} wsId={w.id} /></Sheet>}
  </Card>;
}

export type Agent = { id: string; name: string; installed: boolean; version: string; path: string; hasConfig: boolean; sessions?: boolean; note?: string };
export function AgentCards({ list, usage, loading }: { list: Agent[]; /** Left out where the daemon cannot tell. */ usage?: AgentUsage[]; loading: boolean }) {
  const [shown, setShown] = useState<Agent | null>(null), here = list.filter((a) => a.installed), missing = list.filter((a) => !a.installed), of = (a: Agent) => usage?.find((u) => u.id === a.id);
  return <>
    {here.length > 0 && <div class="dev-grid dev-scroll dev-agents" role="region" aria-label="Agents" tabIndex={0}>{here.map((a) => { const u = of(a); return <Card class="dev-card" key={a.id}>
      <div class="dev-card-head"><b class="card-title truncate">{a.name}</b><span class="faint xs truncate grow">{a.version.replace(/\s*\(.*\)/, "")}</span><IconButton icon="info" label={`Details of ${a.name}`} onClick={() => setShown(a)} /></div>
      {u?.windows.length ? <UsageWindows usage={u} /> : <span class="faint small">{u ? u.kind === "error" ? "Its usage could not be checked" : u.summary : loading ? "Reading usage…" : "Installed"}</span>}
    </Card>; })}</div>}
    {missing.length > 0 && <p class="faint xs">Not installed: {missing.map((a) => a.name).join(", ")}</p>}
    {shown && <Sheet title={shown.name} onClose={() => setShown(null)}><div class="stack">
      <UsageDetails usage={of(shown)} loading={loading} />
      <dl class="kv"><dt>Version</dt><dd>{shown.version || "unknown"}</dd><dt>Path</dt><dd class="mono">{shown.path}</dd><dt>Configured</dt><dd>{shown.hasConfig ? "Yes (has been run on this device)" : "Not yet"}</dd>{shown.sessions === false && <><dt>Chats</dt><dd>Only recognised: Doroko cannot run it</dd></>}{shown.note && <><dt>Sessions</dt><dd>{shown.note}</dd></>}</dl>
    </div></Sheet>}
  </>;
}

export type TileInfo = { icon: IconName; title: string; sub: string; href?: string; onClick?: () => void };
export const Tiles = ({ items }: { items: (TileInfo | false)[] }) => <div class="dev-grid dev-tiles">{items.map((x) => x && <Item key={x.title} href={x.href} onClick={x.onClick}>
  <Icon name={x.icon} size={18} /><span class="item-main grow"><span class="item-title">{x.title}</span><span class="item-sub truncate">{x.sub}</span></span><Icon name="chevron-right" size={16} />
</Item>)}</div>;
