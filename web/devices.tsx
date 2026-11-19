import { useEffect, useState } from "preact/hooks";
import { ago, api, rpc, toast, useLoad } from "./api.ts";
import type { AgentUsage as AgentUsageInfo } from "../shared/agentusage.ts";
import { Icon } from "./icons.tsx";
import { go, href } from "./router.ts";
import { usePageTitle } from "./prefs.ts";
import { FolderBrowser } from "./folders.tsx";
import { LogPreview } from "./logs.tsx";
import { Badge, Button, Card, Disclosure, Dot, Empty, ErrorBox, Field, Header, IconButton, LinkButton, List, Notice, Section, Segmented, Sheet, Spinner, Stat, Stats } from "./ui.tsx";

export type Device = {
  id: string; name: string; os: string; arch: string; version: string; last_seen: number; online: boolean;
  protocol?: number; latest?: string; freshness?: "current" | "outdated" | "ahead"; protocolAhead?: boolean; errors24h?: number;
};
/** Daemons older than protocol 2 predate remote updates: they must be updated by re-running the install command. */
const canUpdateRemotely = (d: Device) => (d.protocol ?? 1) >= 2;
const updateCommand = (os: string) => (os === "win32" ? `irm ${location.origin}/install.ps1 | iex` : `curl -fsSL ${location.origin}/install.sh | sh`);

function AddDevice({ onClose }: { onClose: () => void }) {
  const [cmd, setCmd] = useState("");
  const [plat, setPlat] = useState(/Win/i.test(navigator.platform) ? "windows" : /Mac/i.test(navigator.platform) ? "macos" : "linux");
  const [busy, setBusy] = useState(false);
  const gen = async () => {
    setBusy(true);
    const r = await api("/api/enroll", "POST", { platform: plat });
    setBusy(false);
    if (r.ok) setCmd(r.data.command); else toast("Could not create token", true);
  };
  const copy = async () => { try { await navigator.clipboard.writeText(cmd); toast("Copied"); } catch { toast("Select and copy manually", true); } };
  return (
    <Sheet title="Add device" onClose={onClose}>
      {!cmd ? <>
        <Field label="Target platform" id="plat">
          <select id="plat" value={plat} onChange={(e) => setPlat((e.target as HTMLSelectElement).value)}>
            <option value="windows">Windows (PowerShell)</option>
            <option value="linux">Linux (shell)</option>
            <option value="macos">macOS (shell)</option>
          </select>
        </Field>
        <Button primary block disabled={busy} onClick={gen}>Generate install command</Button>
      </> : <>
        <p class="muted small">Run this on the device. It works once and expires in 15 minutes. Re-run the same command later to update.</p>
        <pre class="codeblock">{cmd}</pre>
        <Button primary block icon="check" onClick={copy}>Copy command</Button>
      </>}
    </Sheet>
  );
}

export function DevicesPage() {
  usePageTitle("Devices");
  const { data, error, loading, reload } = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load devices");
    return r.data;
  }, [], 5000, (e) => e.t === "online");
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Devices"><Button primary sm icon="plus" onClick={() => setAdding(true)}>Add device</Button></Header>
      <div class="page page-left">
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}
        {data?.length === 0 && (
          <Card><Empty icon="monitor" title="No devices yet">
            <p class="small">Install the Doroko daemon on a machine to manage its repos and agents from here.</p>
            <Button primary icon="plus" onClick={() => setAdding(true)}>Add your first device</Button>
          </Empty></Card>
        )}
        <div class="grid">
          {data?.map((d) => (
            <a class="card card-tap" href={href(["d", d.id])} key={d.id}>
              <div class="row">
                <div class="grow stack tight">
                  <div class="card-title row"><span class="cluster"><Dot on={d.online} />{d.name}</span></div>
                  <div class="device-meta"><span>{d.os}/{d.arch}</span><span>v{d.version || "?"}</span><span>{d.online ? "Online" : "Seen " + ago(d.last_seen)}</span>
                    {!!d.errors24h && <Badge tone="danger">{d.errors24h} error{d.errors24h === 1 ? "" : "s"} today</Badge>}
                    {d.freshness === "outdated" && <Badge tone="warn">Update available</Badge>}
                    {(d.freshness === "ahead" || d.protocolAhead) && <Badge tone="accent">Newer than server</Badge>}</div>
                </div>
                <Icon name="chevron-right" class="faint" />
              </div>
            </a>
          ))}
        </div>
      </div>
      {adding && <AddDevice onClose={() => setAdding(false)} />}
    </>
  );
}

// ---------------- device detail ----------------
type Agent = { id: string; name: string; installed: boolean; path: string; version: string; hasConfig: boolean; sessions?: boolean; note?: string };
type Ws = { id: string; name: string; path: string; isGit: boolean; state?: string };

function UsageDetails({ usage, loading }: { usage?: AgentUsageInfo; loading: boolean }) {
  if (!usage && loading) return <p class="faint small">Reading CLI usage…</p>;
  if (!usage) return <p class="faint small">Usage has not been loaded.</p>;
  const tone = usage.kind === "error" ? "warn" : usage.kind === "quota" ? "accent" : usage.kind === "usage" ? "ok" : "neutral";
  const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
  return (
    <div class="usage-panel">
      <div class="usage-heading"><Badge tone={tone}>{usage.summary}</Badge><span class="faint xs">Updated {ago(usage.checkedAt)}</span></div>
      {usage.windows.length > 0 && <div class="usage-windows">
        {usage.windows.map((w) => {
          const left = Math.max(0, 100 - w.usedPercent);
          const reset = w.resetText || (w.resetsAt !== undefined ? new Date(w.resetsAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
          const level = w.usedPercent >= 90 ? "usage-meter-high" : w.usedPercent >= 70 ? "usage-meter-mid" : "";
          return (
            <article class={`usage-card ${level}`} key={`${w.label}:${w.usedPercent}`}>
              <div class="usage-card-heading"><span class="usage-label">{w.label}</span><span class="usage-number"><b>{w.usedPercent}%</b><span>{left}% left</span></span></div>
              <progress class="usage-meter" max={100} value={w.usedPercent} aria-label={`${w.label} quota used`} />
              {reset && <span class="usage-reset">Resets {reset}</span>}
            </article>
          );
        })}
      </div>}
      {!!usage.models?.length && <div class="usage-models">
        {usage.models.map((model) => (
          <article class="usage-model" key={model.name}>
            <b class="usage-model-name">{model.name}</b>
            <div class="usage-model-stats">
              {model.requests !== undefined && <span>{compact.format(model.requests)} requests</span>}
              {model.inputTokens !== undefined && <span>{compact.format(model.inputTokens)} input</span>}
              {model.outputTokens !== undefined && <span>{compact.format(model.outputTokens)} output</span>}
              {model.totalTokens !== undefined && <span>{compact.format(model.totalTokens)} tokens</span>}
              {model.costUsd !== undefined && <span>{usd.format(model.costUsd)}</span>}
            </div>
          </article>
        ))}
      </div>}
      {usage.note && <p class="usage-note">{usage.note}</p>}
    </div>
  );
}

function AddWorkspace({ devId, onClose, onAdded }: { devId: string; onClose: () => void; onAdded: () => void }) {
  const [mode, setMode] = useState<"browse" | "clone">("browse");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const add = async (p: string) => {
    setBusy(true);
    try { await rpc(devId, "ws.add", { path: p }); toast("Workspace added"); onAdded(); onClose(); }
    catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  const clone = async () => {
    setBusy(true);
    try { await rpc(devId, "ws.clone", { url: url.trim() }); toast("Cloning started"); onAdded(); onClose(); }
    catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  return (
    <Sheet title="Add workspace" onClose={onClose} large>
      <Segmented label="Source" value={mode} onChange={setMode} options={[["browse", "Browse folders"], ["clone", "Clone from URL"]]} />
      {mode === "browse" && <FolderBrowser devId={devId} busy={busy} actionLabel="Add workspace" onChoose={add} />}
      {mode === "clone" && (
        <div class="stack">
          <Field label="Repository URL" id="cl" hint="https only. Private repos work if the device already has git credentials configured. It is cloned into ~/Doroko/repos.">
            <input id="cl" value={url} placeholder="https://github.com/owner/repo.git" inputMode="url" autocapitalize="none" autocorrect="off"
              onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
          </Field>
          <Button primary block disabled={busy || !url.trim()} onClick={clone}>Clone repository</Button>
        </div>
      )}
    </Sheet>
  );
}

type WsStatus = { branch: string; ahead: number; behind: number; entries: unknown[] };

/** One workspace row: name, branch and change count (loaded lazily, one at a time, so the daemon is never flooded). */
function WorkspaceRow({ devId, w, index, onRemove }: { devId: string; w: Ws; index: number; onRemove: (w: Ws) => void }) {
  const [st, setSt] = useState<WsStatus | null>(null);
  useEffect(() => {
    if (!w.isGit || w.state) return;
    let dead = false;
    const t = setTimeout(async () => {
      try { const r = await rpc<WsStatus>(devId, "git.status", { ws: w.id }); if (!dead) setSt(r); } catch {}
    }, 250 * index); // stagger: the daemon serves a few requests at a time
    return () => { dead = true; clearTimeout(t); };
  }, [devId, w.id, w.isGit, w.state]);
  const open = w.state ? undefined : href(["d", devId, "w", w.id, "files"]);
  return (
    <div>
      <div class="item">
        <a class="item-link" href={open} aria-disabled={!open}>
          <span class="item-main">
            <span class="item-title cluster"><Icon name={w.isGit ? "branch" : "folder"} size={16} />{w.name}</span>
            <span class="item-sub mono truncate" title={w.path}>{w.state ? (w.state === "cloning" ? "Cloning…" : w.state) : w.path}</span>
          </span>
          <span class="item-end">
            {st && <Badge tone="neutral" mono>{st.branch === "(detached)" ? "detached" : st.branch}</Badge>}
            {st && st.entries.length > 0 && <Badge tone="warn">{st.entries.length} change{st.entries.length === 1 ? "" : "s"}</Badge>}
            {st && st.ahead > 0 && <Badge tone="accent">↑{st.ahead}</Badge>}
            {st && st.behind > 0 && <Badge tone="accent">↓{st.behind}</Badge>}
            {open && <Icon name="chevron-right" size={16} />}
          </span>
        </a>
        {!w.state && <IconButton icon="trash" label={`Remove ${w.name}`} onClick={() => onRemove(w)} />}
      </div>
      {!w.state && <Disclosure flat icon="folder" title="Storage & Doroko worktrees" meta={<span class="small">View</span>}>
        <WorkspaceStoragePanel devId={devId} wsId={w.id} />
      </Disclosure>}
    </div>
  );
}

type FolderUsage = { bytes: number; files: number; complete: boolean };
type WorkspaceStorage = {
  workspace: FolderUsage & { path: string };
  worktrees: {
    task: string; token: string; path: string; title: string; purpose: string; promptTitle?: string;
    run?: { id: string; agent: string; state: string }; patch?: { id: string; iteration: number; state: string };
    canDelete: boolean; deleteBlockReason?: string; bytes: number; files: number; complete: boolean;
  }[];
  totalBytes: number;
  complete: boolean;
};

function diskSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes, unit = -1;
  do { value /= 1024; unit++; } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(1)} ${units[unit]}`;
}

function measuredSize(bytes: number, complete: boolean) { return `${complete ? "" : "At least "}${diskSize(bytes)}`; }

function WorkspaceStoragePanel({ devId, wsId }: { devId: string; wsId: string }) {
  const usage = useLoad<WorkspaceStorage>(() => rpc(devId, "workspace.storage", { ws: wsId }), [devId, wsId]);
  const [deleting, setDeleting] = useState("");
  const remove = async (tree: WorkspaceStorage["worktrees"][number]) => {
    const name = tree.title || tree.token;
    if (!confirm(`Permanently delete “${name}” (${diskSize(tree.bytes)})? The saved run and patch stay in Doroko, but unfinished files that exist only in this folder will be lost.`)) return;
    const key = `${tree.task}/${tree.token}`;
    setDeleting(key);
    try {
      await rpc(devId, "workspace.worktree.delete", { ws: wsId, task: tree.task, token: tree.token });
      toast("Worktree deleted");
      await usage.reload();
    } catch (error) { toast((error as Error).message, true); }
    finally { setDeleting(""); }
  };

  return <div class="cx-storage">
    <p class="faint small">Sizes are estimates. Git data shared by worktrees is counted with the workspace folder.</p>
    {usage.loading && !usage.data && <Spinner />}
    {usage.error && (/invalid request|unknown method/i.test(usage.error)
      ? <Notice tone="warn">Update Doroko on the device to view workspace storage and manage worktrees.</Notice>
      : <ErrorBox msg={usage.error} retry={usage.reload} />)}
    {usage.data && <>
      <dl class="kv cx-storage-totals">
        <dt>Workspace folder</dt><dd>{measuredSize(usage.data.workspace.bytes, usage.data.workspace.complete)} <span class="faint">· {usage.data.workspace.files.toLocaleString()} files</span><span class="mono faint xs cx-storage-path">{usage.data.workspace.path}</span></dd>
        <dt>Doroko worktrees</dt><dd>{measuredSize(usage.data.worktrees.reduce((sum, tree) => sum + tree.bytes, 0), usage.data.worktrees.every((tree) => tree.complete))} <span class="faint">· {usage.data.worktrees.length}</span></dd>
        <dt>Total measured</dt><dd><b>{measuredSize(usage.data.totalBytes, usage.data.complete)}</b></dd>
      </dl>
      {usage.data.worktrees.length > 0 ? <div class="cx-storage-list">
        {usage.data.worktrees.map((tree) => {
          const key = `${tree.task}/${tree.token}`;
          return <div class="cx-storage-row" key={key}>
            <div class="cx-storage-main">
              <div class="cluster"><b>{tree.title}</b><Badge tone={tree.canDelete ? "ok" : "accent"}>{tree.canDelete ? "Can delete" : "In use"}</Badge></div>
              <span class="small"><b>Purpose:</b> {tree.purpose}</span>
              {tree.promptTitle && <span class="faint small"><b>Prompt:</b> {tree.promptTitle}</span>}
              {tree.run && <span class="faint small">Run {tree.run.id} · {tree.run.agent} · {tree.run.state}</span>}
              {tree.patch && <div class="cx-storage-patchline">
                <span class="faint small">Patch #{tree.patch.iteration} · {tree.patch.state}</span>
                <Button sm ghost onClick={() => go(["d", devId, "w", wsId, "agent", "continuous", "patch", tree.task, tree.patch!.id])}>Open patch</Button>
              </div>}
              {!tree.canDelete && tree.deleteBlockReason && <span class="faint small">Cannot delete: {tree.deleteBlockReason}</span>}
              {tree.canDelete && <span class="faint small">Deleting this folder keeps the saved run and patch; unsaved files in it will be lost.</span>}
              <span class="faint small">{measuredSize(tree.bytes, tree.complete)} · {tree.files.toLocaleString()} files</span>
              <span class="mono faint xs cx-storage-path">{tree.path}</span>
            </div>
            <Button sm danger ghost disabled={!tree.canDelete || !!deleting} onClick={() => void remove(tree)}>{deleting === key ? "Deleting…" : "Delete"}</Button>
          </div>;
        })}
      </div> : <p class="faint small">No Doroko worktrees for this workspace.</p>}
    </>}
  </div>;
}

function RenameSheet({ current, onClose, onSave }: { current: string; onClose: () => void; onSave: (n: string) => Promise<void> }) {
  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);
  return (
    <Sheet title="Rename device" onClose={onClose}>
      <form class="stack" onSubmit={async (e) => { e.preventDefault(); setBusy(true); await onSave(name.trim()); setBusy(false); }}>
        <Field label="Name" id="rn"><input id="rn" value={name} maxLength={64} autofocus onInput={(e) => setName((e.target as HTMLInputElement).value)} /></Field>
        <Button primary block type="submit" disabled={busy || !name.trim() || name.trim() === current}>Save</Button>
      </form>
    </Sheet>
  );
}

export function DevicePage({ id }: { id: string }) {
  const dev = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load");
    return r.data.find((d) => d.id === id) ?? null;
  }, [id], 5000, (e) => e.t === "online" && e.dev === id);
  const online = !!dev.data?.online;
  usePageTitle(dev.data?.name);
  const protocol = dev.data?.protocol ?? 1;
  const agents = useLoad(() => (online ? rpc<Agent[]>(id, "agents.detect") : Promise.resolve([])), [id, online]);
  const usage = useLoad(() => (online && protocol >= 4 ? rpc<AgentUsageInfo[]>(id, "agents.usage") : Promise.resolve([])), [id, online, protocol]);
  const wss = useLoad(() => (online ? rpc<Ws[]>(id, "ws.list") : Promise.resolve([])), [id, online], 6000, (e) => e.t === "online" && e.dev === id);
  const [picking, setPicking] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [updating, setUpdating] = useState(0); // time the update was requested; the device restarts, so this shows "Updating…" until its version changes
  useEffect(() => { setUpdating(0); }, [dev.data?.version]);
  useEffect(() => { if (!updating) return; const t = setTimeout(() => setUpdating(0), 4 * 60_000); return () => clearTimeout(t); }, [updating]);

  const updateDaemon = async (force = false) => {
    try {
      const r = await rpc<{ updating: boolean; to?: string; reason?: string }>(id, "daemon.update", { force });
      if (r.updating) { setUpdating(Date.now()); toast(`Updating to v${r.to}. The device restarts and reconnects shortly.`); }
      else toast(r.reason ? r.reason.charAt(0).toUpperCase() + r.reason.slice(1) : "Nothing to update");
    } catch (e) { toast((e as Error).message, true); }
  };

  const removeWs = async (w: Ws) => {
    if (!confirm(`Remove "${w.name}" from Doroko? Files on disk are not touched.`)) return;
    try { await rpc(id, "ws.remove", { ws: w.id }); wss.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  const rename = async (n: string) => {
    const r = await api(`/api/devices/${id}`, "PATCH", { name: n });
    if (r.ok) { setRenaming(false); dev.reload(); } else toast("Could not rename", true);
  };
  const uninstallDevice = async () => {
    if (!dev.data) return;
    if (!dev.data.online) { toast("The device is offline, so it cannot be uninstalled remotely. Use Force remove, or run `doroko uninstall` on it.", true); return; }
    if (!confirm(`Uninstall Doroko from "${dev.data.name}"? This stops the daemon and removes it, its settings and its logs from that machine, and removes the device from the dashboard. Your repos are not touched.`)) return;
    try { await rpc(id, "daemon.uninstall"); } catch (e) { toast((e as Error).message, true); return; }
    await api(`/api/devices/${id}`, "DELETE");
    toast("Doroko is being removed from the device");
    go([]);
  };
  const forceRemove = async () => {
    if (!dev.data) return;
    const note = dev.data.online ? "It will be disconnected now." : "It is offline; it will find out the next time it tries to connect.";
    if (!confirm(`Force remove "${dev.data.name}" from the server? Its access is deleted immediately, even if it is offline. ${note} The software stays on the machine until you run \`doroko uninstall\` there; \`doroko status\` will say the server removed it.`)) return;
    const r = await api(`/api/devices/${id}`, "DELETE");
    if (!r.ok) { toast("Could not remove the device", true); return; }
    toast("Device removed from the server");
    go([]);
  };

  if (dev.loading && !dev.data) return <><Header title="Device" showBack /><Spinner /></>;
  if (!dev.data) return <><Header title="Device" showBack /><div class="page"><ErrorBox msg="Device not found." /></div></>;
  const d = dev.data;
  const installed = agents.data?.filter((a) => a.installed).length ?? 0;
  return (
    <>
      <Header title={d.name} sub={`${d.os}/${d.arch} · v${d.version || "?"}`} showBack>
        <Badge tone={d.online ? "ok" : "neutral"}><Dot on={d.online} />{d.online ? "Online" : "Offline"}</Badge>
        <IconButton icon="pencil" label="Rename device" onClick={() => setRenaming(true)} />
      </Header>
      <div class="page wide">
        {!d.online && <Notice tone="warn">Offline since {ago(d.last_seen)}. It reconnects automatically; workspaces and agents load once it is back.</Notice>}

        {d.freshness === "outdated" && (
          <Notice tone="warn" action={d.online && canUpdateRemotely(d) && <Button sm primary disabled={!!updating} onClick={() => updateDaemon()}>{updating ? "Updating…" : `Update to v${d.latest}`}</Button>}>
            {updating ? <>Updating to v{d.latest}… the device will restart and reconnect.</> : <>This device runs daemon <b>v{d.version || "?"}</b>; <b>v{d.latest}</b> is available.</>}
            {!updating && !canUpdateRemotely(d) && <> This daemon is too old to update from here. Re-run the install command on the device (without a token):<pre class="codeblock">{updateCommand(d.os)}</pre></>}
            {!updating && canUpdateRemotely(d) && !d.online && <> It is offline: update it with <code>doroko update</code> on the device, or here once it is back.</>}
          </Notice>
        )}
        {(d.freshness === "ahead" || d.protocolAhead) && (
          <Notice tone="accent">This device runs a newer daemon (v{d.version}, protocol {d.protocol}) than the server (v{d.latest}). Update the server to match.</Notice>
        )}

        {!!d.errors24h && (
          <Notice tone="danger" action={<LinkButton href={href(["d", id, "logs"], { level: "error" })}>View errors</LinkButton>}>
            The daemon logged <b>{d.errors24h} error{d.errors24h === 1 ? "" : "s"}</b> in the last 24 hours.
          </Notice>
        )}

        <Stats>
          <Stat label="Status"><Dot on={d.online} />{d.online ? "Online" : "Offline"}</Stat>
          <Stat label="Workspaces">{d.online ? (wss.data?.length ?? "…") : "–"}</Stat>
          <Stat label="Agents">{d.online ? (agents.data ? `${installed} of ${agents.data.length}` : "…") : "–"}</Stat>
          <Stat label="Daemon">v{d.version || "?"}{d.freshness === "outdated" && <Badge tone="warn">Update</Badge>}</Stat>
        </Stats>

        <div class="cols">
          <div class="stack loose">
            <Section title="Workspaces" action={d.online && <Button sm primary icon="plus" onClick={() => setPicking(true)}>Add workspace</Button>}>
              {wss.error && <ErrorBox msg={wss.error} retry={wss.reload} />}
              {wss.data && wss.data.length > 0 && <List>{wss.data.map((w, i) => <WorkspaceRow key={w.id} devId={id} w={w} index={i} onRemove={removeWs} />)}</List>}
              {wss.data?.length === 0 && <Card><Empty icon="folder" title="No workspaces yet">
                <p class="small">Add a folder or clone a repo to browse code and manage git from here.</p>
                <Button primary icon="plus" onClick={() => setPicking(true)}>Add workspace</Button>
              </Empty></Card>}
              {!d.online && <p class="faint small">Workspaces are listed when the device is online.</p>}
            </Section>

            <Section title="Agents" action={online && protocol >= 4 && <Button sm disabled={usage.loading} onClick={() => usage.reload()}>Refresh usage</Button>}>
              {agents.error && <ErrorBox msg={agents.error} retry={agents.reload} />}
              {online && protocol < 4 && <Notice tone="warn">Update this daemon to protocol 4 to read CLI usage and run Antigravity sessions.</Notice>}
              {online && protocol >= 4 && protocol < 5 && <Notice tone="accent">Update this daemon to protocol 5 to load CLI model catalogs and choose a model or reasoning level in the Agent tab.</Notice>}
              {usage.error && <ErrorBox msg={usage.error} retry={usage.reload} />}
              {agents.data && (
                <div class="list">
                  {agents.data.map((a) => (
                    <Disclosure flat key={a.id} icon="agent" title={a.name}
                      meta={<><span class="small">{a.installed ? (a.version.replace(/\s*\(.*\)/, "") || "installed") : "not found"}</span>{a.installed && a.sessions === false && <Badge>Detection only</Badge>}<Badge tone={a.installed ? "ok" : "neutral"}>{a.installed ? "Installed" : "Missing"}</Badge></>}>
                      {a.installed ? (
                        <div class="stack tight">
                          {protocol >= 4 && <UsageDetails usage={usage.data?.find((u) => u.id === a.id)} loading={usage.loading} />}
                          <dl class="kv"><dt>Version</dt><dd>{a.version || "unknown"}</dd><dt>Path</dt><dd class="mono">{a.path}</dd><dt>Configured</dt><dd>{a.hasConfig ? "Yes (has been run on this device)" : "Not yet"}</dd>{a.note && <><dt>Sessions</dt><dd>{a.note}</dd></>}</dl>
                        </div>
                      ) : <p class="faint small">Not detected on this device (PATH and common install locations were searched).</p>}
                    </Disclosure>
                  ))}
                </div>
              )}
              <p class="faint xs">Refresh to read each CLI's account quota or recent usage. Run full-access sessions from a workspace's Agent tab.</p>
            </Section>
          </div>

          <aside class="stack">
            <Disclosure icon="info" title="Device details" defaultOpen={typeof matchMedia === "function" && matchMedia("(min-width: 1000px)").matches}>
              <dl class="kv">
                <dt>Name</dt><dd>{d.name}</dd>
                <dt>System</dt><dd>{d.os}/{d.arch}</dd>
                <dt>Daemon</dt><dd>v{d.version || "?"} <span class="faint">(protocol {d.protocol ?? 1})</span></dd>
                <dt>Server offers</dt><dd>v{d.latest ?? "?"}</dd>
                <dt>Last seen</dt><dd>{d.online ? "now" : ago(d.last_seen) + " ago"}</dd>
                <dt>ID</dt><dd class="mono">{d.id}</dd>
              </dl>
            </Disclosure>
            <Disclosure icon="terminal" title="Daemon log"><LogPreview id={id} /></Disclosure>
            <Disclosure icon="settings" title="Manage device">
              <div class="stack tight">
                <Button block icon="pencil" onClick={() => setRenaming(true)}>Rename</Button>
                <Button block icon="check" disabled={!d.online || !canUpdateRemotely(d) || !!updating} onClick={() => updateDaemon(d.freshness === "current")}>
                  {d.freshness === "current" ? "Reinstall daemon" : "Update daemon"}
                </Button>
                <Button block danger icon="power" onClick={uninstallDevice} disabled={!d.online}>Uninstall from device</Button>
                <Button block danger ghost icon="trash" onClick={forceRemove}>Force remove from server</Button>
              </div>
              <p class="faint xs"><span class="bold">Uninstall</span> removes Doroko from the machine itself (it must be online). <span class="bold">Force remove</span> deletes the device's access on the server right away, even when it is offline; the device learns about it the next time it connects (<code>doroko status</code> shows it) and can finish with <code>doroko uninstall</code>.</p>
            </Disclosure>
          </aside>
        </div>
      </div>
      {picking && <AddWorkspace devId={id} onClose={() => setPicking(false)} onAdded={wss.reload} />}
      {renaming && <RenameSheet current={d.name} onClose={() => setRenaming(false)} onSave={rename} />}
    </>
  );
}
