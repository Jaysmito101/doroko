import { useState } from "preact/hooks";
import { ago, api, rpc, toast, useLoad } from "./api.ts";
import { go, href } from "./router.ts";
import { Dot, ErrorBox, Header, Sheet, Spinner } from "./ui.tsx";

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
        <label for="plat">Target platform</label>
        <select id="plat" value={plat} onChange={(e) => setPlat((e.target as HTMLSelectElement).value)}>
          <option value="windows">Windows (PowerShell)</option>
          <option value="linux">Linux (shell)</option>
          <option value="macos">macOS (shell)</option>
        </select>
        <button class="primary block" disabled={busy} onClick={gen}>Generate install command</button>
      </> : <>
        <p class="mute">Run this on the device. It works once and expires in 15 minutes. Re-run the same command later to update.</p>
        <pre class="cmd">{cmd}</pre>
        <button class="primary block" onClick={copy}>Copy command</button>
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
      <Header title="Devices"><button class="primary sm" onClick={() => setAdding(true)}>+ Add</button></Header>
      <div class="content">
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}
        {data?.length === 0 && (
          <div class="card empty"><p>No devices yet.</p><button class="primary" onClick={() => setAdding(true)}>Add your first device</button></div>
        )}
        <div class="grid">
          {data?.map((d) => (
            <a class="card tap" href={href(["d", d.id])} key={d.id}>
              <div class="row">
                <div>
                  <div class="name"><Dot on={d.online} />{d.name}</div>
                  <div class="mute">{d.os}/{d.arch} · v{d.version || "?"} · {d.online ? "online" : "last seen " + ago(d.last_seen)}</div>
                </div>
                <span class="chev">›</span>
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
      <label for="cl">Clone from URL (https only)</label>
      <div class="inline">
        <input id="cl" value={url} placeholder="https://github.com/owner/repo.git" inputMode="url" autocapitalize="none" onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
        <button class="primary" disabled={busy || !url} onClick={clone}>Clone</button>
      </div>
      <div class="mute small">Private repos work if the device already has git credentials configured.</div>
      <hr />
      <strong>Or pick an existing folder</strong>
      {error && <ErrorBox msg={error} />}
      {loading && !data && <Spinner />}
      {data && <>
        <div class="crumb mono">{data.path}</div>
        <button class="primary block" disabled={busy} onClick={() => add(data.path)}>Use this folder</button>
        <div class="list">
          {data.parent && <button class="row item" onClick={() => setPath(data.parent!)}>‹ ..</button>}
          {data.dirs.map((d) => (
            <button class="row item" key={d.path} onClick={() => setPath(d.path)}>
              <span>📁 {d.name}</span>{d.isGit && <span class="badge added">git</span>}
            </button>
          ))}
          {data.dirs.length === 0 && <p class="mute pad">No subfolders.</p>}
        </div>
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
  if (!data.length) return <p class="mute">No logs yet.</p>;
  return <pre class="logs">{data.map((r) => `${new Date(r.ts).toLocaleTimeString()} ${r.level.toUpperCase().padEnd(5)} ${r.msg}`).join("\n")}</pre>;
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
  const revoke = async () => {
    if (!dev.data || !confirm(`Revoke "${dev.data.name}"? It will disconnect and must be re-enrolled.`)) return;
    await api(`/api/devices/${id}`, "DELETE");
    go([]);
  };

  if (dev.loading && !dev.data) return <><Header title="Device" showBack /><Spinner /></>;
  if (!dev.data) return <><Header title="Device" showBack /><div class="content"><ErrorBox msg="Device not found." /></div></>;
  const d = dev.data;
  return (
    <>
      <Header title={d.name} sub={`${d.os}/${d.arch} · v${d.version || "?"}`} showBack>
        <Dot on={d.online} />
      </Header>
      <div class="content">
        {!d.online && <div class="card warnbox">Device is offline (last seen {ago(d.last_seen)}). Reconnects automatically.</div>}

        <h2>Workspaces</h2>
        {wss.error && <ErrorBox msg={wss.error} retry={wss.reload} />}
        <div class="grid">
          {wss.data?.map((w) => (
            <div class="card" key={w.id}>
              <div class="row">
                <a class="grow tap" href={w.state === "cloning" ? undefined : href(["d", id, "w", w.id, "changes"])}>
                  <div class="name">{w.name} {w.isGit && <span class="badge added">git</span>}</div>
                  <div class="mute mono small">{w.state ? (w.state === "cloning" ? "cloning…" : w.state) : w.path}</div>
                </a>
                {!w.state && <button class="sm danger" onClick={() => removeWs(w)}>Remove</button>}
              </div>
            </div>
          ))}
        </div>
        {d.online && <button class="block" onClick={() => setPicking(true)}>+ Add folder or repo</button>}
        {wss.data?.length === 0 && <p class="mute">No workspaces yet. Add a folder or clone a repo to browse code and manage git from here.</p>}

        <h2>Agents</h2>
        {agents.error && <ErrorBox msg={agents.error} retry={agents.reload} />}
        <div class="grid">
          {agents.data?.map((a) => (
            <div class="card" key={a.id}>
              <div class="row">
                <div>
                  <div class="name">{a.name}</div>
                  <div class="mute small">
                    {a.installed ? <>{a.version || "installed"}{a.hasConfig ? " · configured" : ""}</> : "Not detected on this device"}
                  </div>
                  {a.installed && <div class="mono mute small">{a.path}</div>}
                </div>
                <span class={"badge " + (a.installed ? "added" : "deleted")}>{a.installed ? "installed" : "missing"}</span>
              </div>
            </div>
          ))}
        </div>
        <p class="mute small">Detected automatically (PATH and common install locations). Session control is coming next.</p>

        <h2>Activity log</h2>
        <button class="block" onClick={() => setShowLogs(!showLogs)}>{showLogs ? "Hide log" : "Show daemon log"}</button>
        {showLogs && <DeviceLogs id={id} />}

        <h2>Manage</h2>
        <button class="block" onClick={rename}>Rename device</button>

        <h2>Danger zone</h2>
        <button class="danger block" onClick={revoke}>Revoke this device</button>
      </div>
      {picking && <FolderPicker devId={id} onClose={() => setPicking(false)} onAdded={wss.reload} />}
    </>
  );
}
