import { useState } from "preact/hooks";
import { ago, api, rpc, toast, useLoad } from "./api.ts";
import { Icon } from "./icons.tsx";
import { go, href } from "./router.ts";
import { Badge, Button, Card, Dot, Empty, ErrorBox, Field, Header, Item, List, Notice, Section, Sheet, Spinner } from "./ui.tsx";

export type Device = { id: string; name: string; os: string; arch: string; version: string; last_seen: number; online: boolean };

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
  const { data, error, loading, reload } = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load devices");
    return r.data;
  }, [], 5000);
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Devices"><Button primary sm icon="plus" onClick={() => setAdding(true)}>Add device</Button></Header>
      <div class="page">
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
                  <div class="device-meta"><span>{d.os}/{d.arch}</span><span>v{d.version || "?"}</span><span>{d.online ? "Online" : "Seen " + ago(d.last_seen)}</span></div>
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
type Agent = { id: string; name: string; installed: boolean; path: string; version: string; hasConfig: boolean };
type Ws = { id: string; name: string; path: string; isGit: boolean; state?: string };
type Browse = { path: string; parent: string | null; dirs: { name: string; path: string; isGit: boolean }[] };

function FolderPicker({ devId, onClose, onAdded }: { devId: string; onClose: () => void; onAdded: () => void }) {
  const [path, setPath] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const { data, error, loading } = useLoad(() => rpc<Browse>(devId, "ws.browse", { path }), [path]);
  const add = async (p: string) => {
    setBusy(true);
    try { await rpc(devId, "ws.add", { path: p }); toast("Folder added"); onAdded(); onClose(); }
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
    <Sheet title="Add folder or repo" onClose={onClose}>
      <Field label="Clone from URL" id="cl" hint="https only. Private repos work if the device already has git credentials configured.">
        <div class="input-row">
          <input id="cl" value={url} placeholder="https://github.com/owner/repo.git" inputMode="url" autocapitalize="none" onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
          <Button primary disabled={busy || !url} onClick={clone}>Clone</Button>
        </div>
      </Field>
      <hr />
      <div class="eyebrow">Or pick an existing folder</div>
      {error && <ErrorBox msg={error} />}
      {loading && !data && <Spinner />}
      {data && <>
        <div class="mono faint small">{data.path}</div>
        <Button primary block disabled={busy} onClick={() => add(data.path)}>Use this folder</Button>
        <List>
          {data.parent && <Item onClick={() => setPath(data.parent!)}><span class="item-lead"><Icon name="chevron-left" size={16} />Parent folder</span></Item>}
          {data.dirs.map((d) => (
            <Item key={d.path} onClick={() => setPath(d.path)}>
              <span class="item-lead"><Icon name="folder" size={16} />{d.name}</span>
              {d.isGit && <Badge tone="accent">git</Badge>}
            </Item>
          ))}
          {data.dirs.length === 0 && <p class="faint small pad">No subfolders.</p>}
        </List>
      </>}
    </Sheet>
  );
}

type LogRow = { seq: number; ts: number; level: string; msg: string };
function DeviceLogs({ id }: { id: string }) {
  const { data, error } = useLoad(async () => {
    const r = await api<LogRow[]>(`/api/devices/${id}/logs`);
    if (!r.ok) throw new Error("failed to load logs");
    return r.data;
  }, [id], 5000);
  if (error) return <ErrorBox msg={error} />;
  if (!data) return <Spinner />;
  if (!data.length) return <p class="faint small">No logs yet.</p>;
  return <pre class="logbox">{data.map((r) => `${new Date(r.ts).toLocaleTimeString()} ${r.level.toUpperCase().padEnd(5)} ${r.msg}`).join("\n")}</pre>;
}

export function DevicePage({ id }: { id: string }) {
  const dev = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load");
    return r.data.find((d) => d.id === id) ?? null;
  }, [id], 5000);
  const online = !!dev.data?.online;
  const agents = useLoad(() => (online ? rpc<Agent[]>(id, "agents.detect") : Promise.resolve([])), [id, online]);
  const wss = useLoad(() => (online ? rpc<Ws[]>(id, "ws.list") : Promise.resolve([])), [id, online], 4000);
  const [picking, setPicking] = useState(false);
  const [showLogs, setShowLogs] = useState(false);

  const removeWs = async (w: Ws) => {
    if (!confirm(`Remove "${w.name}" from Doroko? Files on disk are not touched.`)) return;
    try { await rpc(id, "ws.remove", { ws: w.id }); wss.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  const rename = async () => {
    if (!dev.data) return;
    const n = prompt("Device name", dev.data.name)?.trim();
    if (!n || n === dev.data.name) return;
    const r = await api(`/api/devices/${id}`, "PATCH", { name: n });
    if (r.ok) dev.reload(); else toast("Could not rename", true);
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
  return (
    <>
      <Header title={d.name} sub={`${d.os}/${d.arch} · v${d.version || "?"}`} showBack><Dot on={d.online} /></Header>
      <div class="page">
        {!d.online && <Notice tone="warn">Device is offline (last seen {ago(d.last_seen)}). It reconnects automatically.</Notice>}

        <Section title="Workspaces" action={d.online && <Button sm icon="plus" onClick={() => setPicking(true)}>Add</Button>}>
          {wss.error && <ErrorBox msg={wss.error} retry={wss.reload} />}
          {wss.data && wss.data.length > 0 && (
            <List>
              {wss.data.map((w) => (
                <div class="item" key={w.id}>
                  <a class="item-main" href={w.state === "cloning" ? undefined : href(["d", id, "w", w.id, "changes"])}>
                    <div class="item-title cluster"><Icon name="folder" size={16} />{w.name}{w.isGit && <Badge tone="accent">git</Badge>}</div>
                    <div class="item-sub mono truncate">{w.state ? (w.state === "cloning" ? "Cloning…" : w.state) : w.path}</div>
                  </a>
                  {!w.state && <Button sm ghost onClick={() => removeWs(w)}>Remove</Button>}
                </div>
              ))}
            </List>
          )}
          {wss.data?.length === 0 && <Card><Empty icon="folder" title="No workspaces yet">
            <p class="small">Add a folder or clone a repo to browse code and manage git from here.</p>
          </Empty></Card>}
        </Section>

        <Section title="Agents">
          {agents.error && <ErrorBox msg={agents.error} retry={agents.reload} />}
          <List>
            {agents.data?.map((a) => (
              <div class="item" key={a.id}>
                <div class="item-main">
                  <div class="item-title cluster"><Icon name="agent" size={16} />{a.name}</div>
                  <div class="item-sub">{a.installed ? <>{a.version || "Installed"}{a.hasConfig ? " · configured" : ""}</> : "Not detected on this device"}</div>
                  {a.installed && <div class="item-sub mono truncate">{a.path}</div>}
                </div>
                <Badge tone={a.installed ? "ok" : "neutral"}>{a.installed ? "Installed" : "Missing"}</Badge>
              </div>
            ))}
          </List>
          <p class="faint xs">Detected from PATH and common install locations. Run read-only sessions from a workspace's Agent tab.</p>
        </Section>

        <Section title="Activity log">
          <div><Button sm onClick={() => setShowLogs(!showLogs)}>{showLogs ? "Hide daemon log" : "Show daemon log"}</Button></div>
          {showLogs && <DeviceLogs id={id} />}
        </Section>

        <Section title="Manage">
          <div class="cluster">
            <Button onClick={rename}>Rename device</Button>
            <Button danger onClick={uninstallDevice}>Uninstall from device</Button>
            <Button danger ghost onClick={forceRemove}>Force remove from server</Button>
          </div>
          <p class="faint xs"><span class="bold">Uninstall</span> removes Doroko from the machine itself (it must be online). <span class="bold">Force remove</span> deletes the device's access on the server right away, even when it is offline; the device is told the next time it connects (<code>doroko status</code> shows it) and can finish with <code>doroko uninstall</code>.</p>
        </Section>
      </div>
      {picking && <FolderPicker devId={id} onClose={() => setPicking(false)} onAdded={wss.reload} />}
    </>
  );
}
