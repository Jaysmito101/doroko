import { lastCopyWarning } from "./recoveryui.tsx";
import { BASE, STATIC } from "./build.ts";
import { SetupDevice } from "./setupui.tsx";
import { LocalBadge } from "./local.tsx";
import { NetworkMap } from "./networkmap.tsx";
import { useEffect, useState } from "preact/hooks";
import { ago, api, rpc, setShared, toast, useLoad } from "./api.ts";
import { validateSignedReleaseShape } from "../shared/release.ts";
import { UsageDetails } from "./agentusage.tsx";
import { useAgentUsage } from "./agentusagekept.ts";
import { Icon } from "./icons.tsx";
import { go, href, useRoute } from "./router.ts";
import { metText } from "./meetui.tsx";
import { onRtcChange, rtcInfo } from "./rtcrpc.ts";
import { approvalHeld, holdApproval } from "./approvals.ts";
import { DIRECT_UPDATE_PROTOCOL } from "../shared/compareversion.ts";
import { SpeedLine } from "./topbar.tsx";
import { usePageTitle } from "./prefs.ts";
import { approveUpdate, localState, myAccountCode, pushRevocations, revoke } from "./accountkey.ts";
import { PairDevice } from "./pairui.tsx";
import { FolderBrowser } from "./folders.tsx";
import { LogPreview } from "./logs.tsx";
import { WorkspaceStoragePanel } from "./storage.tsx";
import { Editors } from "./editors.tsx";
import { Badge, Button, Card, Disclosure, Dot, Empty, ErrorBox, Field, Header, IconButton, LinkButton, List, Notice, Section, Segmented, Select, Sheet, Spinner, Stat, Stats } from "./ui.tsx";

export type Device = {
  id: string; name: string; os: string; arch: string; version: string; last_seen: number; online: boolean;
  /** From the settings the devices share (web/devicelist.ts). */
  own?: string; alias?: string; group?: string; favorite?: boolean; shared?: boolean;
  protocol?: number; latest?: string; fingerprint?: string; freshness?: "current" | "outdated" | "ahead"; protocolAhead?: boolean;
  /** It must update before anything else: it counts as offline, but takes the approval for that. */
  refused?: boolean;
  /** Its update is approved, and waits in this browser until the device is back. */
  approved?: boolean;
  /** Its public key; and false while it is connected but not authorized for the account yet. */
  pk?: string; member?: boolean;
};
const seen = (at: number) => at ? "Seen " + ago(at) : "Offline";
const canUpdateRemotely = (d: Device) => (d.protocol ?? 1) >= DIRECT_UPDATE_PROTOCOL;

/**
 * Add a device, in one flow: the install command (which also tells the device which account key it joins), then, once the device is online,
 * enter the code printed by the device in a browser that holds the account key.
 */
function AddDevice({ onClose }: { onClose: () => void }) {
  const [by, setBy] = useState<"server" | "relays">(STATIC ? "relays" : "server");
  if (by === "relays") return <SetupDevice onClose={onClose} {...(STATIC ? {} : { onServer: () => setBy("server") })} />;
  return <AddWithServer onClose={onClose} onRelays={() => setBy("relays")} />;
}
function AddWithServer({ onClose, onRelays }: { onClose: () => void; onRelays: () => void }) {
  const [install, setInstall] = useState<{ command: string; enrollment: string; expiresInSec: number } | null>(null);
  const [plat, setPlat] = useState(/Win/i.test(navigator.platform) ? "windows" : /Mac/i.test(navigator.platform) ? "macos" : "linux");
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<{ id: string; name: string } | null>(null);
  const [canAuthorize, setCanAuthorize] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!install || found) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const r = await api<{ device: Pick<Device, "id" | "name"> | null; error?: string }>(`/api/enroll/status?id=${install.enrollment}`).catch(() => null);
      if (!active) return;
      if (r?.ok && r.data.device) { setFound(r.data.device); return; }
      if (r?.status === 404) { setError(r.data.error ?? "This install command expired."); return; }
      timer = setTimeout(poll, 2500);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [install, found]);
  const gen = async () => {
    setBusy(true);
    setError("");
    try {
      const [r, code, local] = await Promise.all([
        api<NonNullable<typeof install> & { error?: string }>("/api/enroll", "POST", { platform: plat }), myAccountCode(), localState(),
      ]);
      if (!r.ok) throw new Error(r.data.error ?? "Could not generate the install command.");
      if (!code || !local.trusted) throw new Error("Trust this browser for your account before adding a device.");
      const c = r.data.command;
      const command = plat === "windows" ? `$env:DOROKO_ACCOUNT='${code}'; ${c}` : c.replace("| DOROKO_TOKEN=", `| DOROKO_ACCOUNT='${code}' DOROKO_TOKEN=`);
      setCanAuthorize(local.hasRoot);
      setInstall({ ...r.data, command });
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const copy = async () => { if (!install) return; try { await navigator.clipboard.writeText(install.command); toast("Copied"); } catch { toast("Select and copy manually", true); } };
  return (
    <Sheet title={found ? `Authorize ${found.name}` : "Add device"} onClose={onClose}>
      {found ? (canAuthorize ? <PairDevice deviceId={found.id} name={found.name} onDone={onClose} />
        : <Notice tone="warn">{found.name} is online. Authorize it from a browser that holds your account key, or enter your recovery code in Account to do it here.</Notice>)
      : !install ? <>
        <Field label="Target platform" id="plat">
          <Select id="plat" value={plat} onChange={setPlat} options={[{ value: "windows", label: "Windows", hint: "PowerShell" }, { value: "linux", label: "Linux", hint: "shell" }, { value: "macos", label: "macOS", hint: "shell" }]} />
        </Field>
        {error && <Notice tone="warn">{error}</Notice>}
        <Button primary block disabled={busy} onClick={gen}>Generate install command</Button>
        <Button ghost block disabled={busy} onClick={onRelays}>Add it without the server</Button>
      </> : <>
        <ol class="steps-list small">
          <li>Run this on the device within {Math.ceil(install.expiresInSec / 60)} minutes.</li>
          <li>{canAuthorize
            ? "Keep this open and enter the pairing code from the install output when the device comes online."
            : "Save the pairing code from the install output. In a browser that holds your account key, open Account → Account key and select Authorize beside the device."}</li>
        </ol>
        <pre class="codeblock">{install.command}</pre>
        {error ? <><Notice tone="warn">{error}</Notice><Button block onClick={() => { setInstall(null); setError(""); }}>Generate another command</Button></> : <>
          <Button primary block icon="copy" onClick={copy}>Copy command</Button>
          <div class="pair-wait"><Spinner /><span class="faint small">Waiting for the device to come online…</span></div>
        </>}
      </>}
    </Sheet>
  );
}

function SharedDeviceEditor({ device, close, reload }: { device: Device; close: () => void; reload: () => Promise<void> }) {
  const own = device.own ?? device.name;
  const [alias, setAlias] = useState(device.alias ?? "");
  const [group, setGroup] = useState(device.group ?? "");
  const [favorite, setFavorite] = useState(!!device.favorite);
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try {
      const all = [
        { field: "name" as const, value: alias.trim(), old: device.alias ?? "" },
        { field: "group" as const, value: group.trim(), old: device.group ?? "" },
        { field: "favorite" as const, value: favorite ? "on" : "off", old: device.favorite ? "on" : "off" },
      ];
      await setShared(device.id, all.filter((c) => c.value !== c.old).map(({ field, value }) => ({ field, value })));
      close();
    } catch (e) { toast((e as Error).message, true); }
    finally { await reload(); setBusy(false); }
  }
  return <Sheet title={`Shared settings · ${device.name}`} onClose={close}>
    <form class="stack" onSubmit={e => { e.preventDefault(); void save(); }}>
      <Field label="Name" id="alias"><input id="alias" placeholder={own} maxLength={64} value={alias} onInput={e => setAlias(e.currentTarget.value)} /></Field>
      <Field label="Group" id="group"><input id="group" placeholder="Work, Home…" maxLength={64} value={group} onInput={e => setGroup(e.currentTarget.value)} /></Field>
      <label class="cluster"><input type="checkbox" checked={favorite} onChange={e => setFavorite(e.currentTarget.checked)} /> Favorite</label>
      <p class="small">Your devices keep this and pass it on to each other. Clear a field to reset it. Commands take this name as well as the device's own, {own}.</p>
      <Button primary block type="submit" disabled={busy}>Save</Button>
    </form>
  </Sheet>;
}

export function DevicesPage() {
  usePageTitle("Devices");
  const { data, error, loading, reload } = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load devices");
    return r.data;
  }, [], 5000, (e) => e.t === "online");
  const [mapping, setMapping] = useState(false);
  const [adding, setAdding] = useState(false);
  const route = useRoute();
  useEffect(() => { if (route.q.has("add")) { setAdding(true); history.replaceState(null, "", href(["devices"])); } }, [route]); // the end of the tour (web/tour.ts)
  const [editing, setEditing] = useState<string>();
  const devices = data ?? [], online = devices.filter((d) => d.online);
  const selected = devices.find((d) => d.id === editing);
  return (
    <>
      <Header title="Devices"><Button sm icon="globe" onClick={() => setMapping(true)}>Network map</Button><Button primary sm icon="plus" onClick={() => setAdding(true)}>Add device</Button></Header>
      <div class="page page-left">
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}
        {mapping && <NetworkMap devices={devices} close={() => setMapping(false)} />}
        {data?.length === 0 && (
          <Card><Empty icon="monitor" title="No devices yet">
            <p class="small">Install the Doroko daemon on a machine to manage its repos and agents from here.</p>
            <Button primary icon="plus" onClick={() => setAdding(true)}>Add your first device</Button>
          </Empty></Card>
        )}
        {selected && <SharedDeviceEditor key={selected.id} device={selected} close={() => setEditing(undefined)} reload={reload} />}
        {!!devices.length && <div class="fleet">
          <div><span class="eyebrow">Devices online</span><strong>{online.length} <small>/ {devices.length}</small></strong></div>
          <div class="fleet-meter" aria-hidden="true"><i style={{width: online.length / devices.length * 100 + "%"}} /></div>
        </div>}
        <div class="grid machines">
          {devices.map((d) => (
            <div class="stack tight machine" data-up={String(!!d.online)} key={d.id}>
            <a class="card card-tap" href={href(["d", d.id])} key={d.id}>
              <div class="row">
                <div class="grow stack tight">
                  <div class="card-title row"><span class="cluster"><Icon name="monitor" size={18} />{d.favorite && "★ "}{d.name}{d.online && <LocalBadge dev={d.id} />}</span>{d.group && <Badge>{d.group}</Badge>}</div>
                  <div class="device-meta"><span>{d.os}/{d.arch}</span><span>v{d.version || "?"}</span><span>{d.online ? "Online" : seen(d.last_seen)}</span>
                    {(d.freshness === "outdated" || d.refused) && <Badge tone="warn">{approvalHeld(d) ? "Update approved" : d.refused ? "Approve update" : "Update available"}</Badge>}
                    {(d.freshness === "ahead" || d.protocolAhead) && <Badge tone="accent">{STATIC ? "Newer than the release" : "Newer than server"}</Badge>}</div>
                </div>
                <Icon name="chevron-right" class="faint" />
              </div>
            </a>
            {d.shared && !!online.length && <Button sm onClick={() => setEditing(d.id)}>Shared settings</Button>}
            </div>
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
      {!w.state && <Disclosure flat icon="drive" title="Storage" meta={<span class="small">Free up space</span>}>
        <WorkspaceStoragePanel devId={devId} wsId={w.id} />
      </Disclosure>}
    </div>
  );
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

type TunnelRow = { device: string; remote: number; local: number; state: "listening" | "error"; error?: string; connections: number; peer?: string };
type TunnelInfo = { opened: TunnelRow[]; exposed: number[]; inbound: { peer: string; connections: number; ports: number[] }[] };

/**
 * The port tunnels this device is part of: the ones opened here (localhost:PORT leading to another device), the ports it exposes to your other devices,
 * and who is using them. Closing is always available (it is the safe direction): one tunnel, one exposed port, or all of them at once.
 * Opening is done on the device itself (`doroko tunnel add` / `doroko expose`), never from here.
 */
/** How this tab reaches the device right now: straight to it, or through the TURN relay. Appears once a request has opened the channel. */
function ConnectionRoute({ id, online }: { id: string; online: boolean }) {
  const [, tick] = useState(0);
  useEffect(() => onRtcChange(() => tick((n) => n + 1)), []);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 3000); return () => clearInterval(t); }, []);
  if (!online) return <span class="faint">–</span>;
  const i = rtcInfo(id);
  if (i.state === "open") {
    const ms = i.rtt !== undefined ? ` · ${i.rtt} ms` : "";
    if (i.route === "relay" || i.route === "server") return <span title={`No direct path was found yet, so traffic goes through ${i.route === "server" ? "the Doroko server's relay" : "your TURN relay"}, which cannot read it. Doroko keeps looking for a direct one.`}><Badge tone="warn">{i.route === "server" ? "Server relay" : "TURN relay"}{ms}</Badge></span>;
    return <span title="Straight between this browser and the device">{i.route === "direct" ? "Direct" : "Open"}{ms}</span>;
  }
  if (i.state === "connecting") return <>{i.error ? "Retrying…" : "Connecting…"}</>;
  if (i.state === "failing") return <span class="err-text" title={i.error}>Can't reach</span>;
  return <span class="faint">Not open</span>;
}

/** What introduced this tab and the device: a relay, the server, or another device. */
function MetLine({ id }: { id: string }) {
  const [, tick] = useState(0);
  useEffect(() => onRtcChange(() => tick((n) => n + 1)), []);
  const i = rtcInfo(id);
  return i.state === "open" && i.met ? <span class="faint xs">{metText(i.met)}</span> : null;
}

function TunnelsSection({ id, online }: { id: string; online: boolean }) {
  const t = useLoad<TunnelInfo | null>(() => (online ? rpc<TunnelInfo>(id, "tunnel.status") : Promise.resolve(null)), [id, online], 4000);
  const [busy, setBusy] = useState("");
  const run = async (label: string, method: string, params: Record<string, unknown>, ok: string) => {
    setBusy(label);
    try { await rpc(id, method, params); toast(ok); await t.reload(); } catch (e) { toast((e as Error).message, true); }
    setBusy("");
  };
  const d = t.data;
  const none = !d || (!d.opened.length && !d.exposed.length);
  const unsupported = !!t.error && /invalid|unknown/i.test(t.error);
  if (unsupported || (!online) || (!d && !t.error)) return unsupported ? null : (
    <Section title="Tunnels"><p class="faint xs">{online ? "Loading…" : "Shown when the device is online."}</p></Section>
  );
  const total = d ? d.opened.length + d.exposed.length : 0;
  return (
    <Section title="Tunnels" action={d && total > 0 ? <Button sm ghost danger icon="x" disabled={!!busy}
      onClick={() => { if (confirm("Close every tunnel on this device? Tunnels opened here are removed, nothing stays exposed, and open connections end at once.")) void run("all", "tunnel.killAll", {}, "All tunnels closed"); }}>Close all</Button> : undefined}>
      {t.error && !d && <ErrorBox msg={t.error} retry={t.reload} />}
      {d && none && <p class="faint xs">No tunnels. Expose a port on this device with <code>doroko expose &lt;port&gt;</code>, or open another device's port here with <code>doroko tunnel add &lt;device&gt; &lt;port&gt;</code>. Everything is end-to-end encrypted{STATIC ? "." : ": this server only relays it."}</p>}
      {d && d.opened.length > 0 && <>
        <p class="small"><b>Opened here</b> <span class="faint xs">(localhost on this device leads to another device)</span></p>
        <div class="list">{d.opened.map((x) => (
          <div class="item" key={x.local}>
            <span class="item-main">
              <span class="item-title mono">localhost:{x.local} → {x.device}:{x.remote}</span>
              <span class="item-sub">{x.state === "listening" ? <><Dot on /> listening{x.connections ? ` · ${x.connections} open connection${x.connections === 1 ? "" : "s"}` : ""}</> : <span class="warn-text">Not working: {x.error ?? "not listening"}</span>}{x.state === "listening" && x.error ? <span class="faint"> · last error: {x.error}</span> : null}</span>
            </span>
            <IconButton icon="x" label={`Close tunnel on localhost:${x.local}`} disabled={!!busy} onClick={() => { if (confirm(`Close the tunnel on localhost:${x.local}? Its open connections end at once.`)) void run("k" + x.local, "tunnel.kill", { local: x.local }, "Tunnel closed"); }} />
          </div>
        ))}</div>
      </>}
      {d && d.exposed.length > 0 && <>
        <p class="small"><b>Exposed here</b> <span class="faint xs">(your other devices can reach these ports on this device, loopback only)</span></p>
        <div class="list">{d.exposed.map((port) => {
          const users = d.inbound.filter((i) => i.ports.includes(port));
          return (
            <div class="item" key={port}>
              <span class="item-main">
                <span class="item-title mono">127.0.0.1:{port}</span>
                <span class="item-sub">{users.length ? <>{users.map((u) => `${u.peer} (${u.connections})`).join(", ")} using it now</> : "no one is using it right now"}</span>
              </span>
              <IconButton icon="x" label={`Stop exposing port ${port}`} disabled={!!busy} onClick={() => { if (confirm(`Stop exposing port ${port}? Connections through it end at once.`)) void run("u" + port, "tunnel.unexpose", { port }, "Port is no longer exposed"); }} />
            </div>
          );
        })}</div>
      </>}
    </Section>
  );
}

export function DevicePage({ id }: { id: string }) {
  const dev = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("failed to load");
    const d = r.data.find((x) => x.id === id);
    return d ? { ...d, approved: approvalHeld(d) } : null;
  }, [id], 5000, (e) => e.t === "online" && e.dev === id);
  const online = !!dev.data?.online;
  usePageTitle(dev.data?.name);
  const protocol = dev.data?.protocol ?? 1;
  const agents = useLoad(() => (online ? rpc<Agent[]>(id, "agents.detect") : Promise.resolve([])), [id, online]);
  const usages = useAgentUsage([{ id, online: online && protocol >= 4 }]), usage = usages.of(id);
  const wss = useLoad(() => (online ? rpc<Ws[]>(id, "ws.list") : Promise.resolve([])), [id, online], 6000, (e) => e.t === "online" && e.dev === id);
  // `doroko update` waiting in a terminal on the device, which says so on its own channel to this browser
  const asks = useLoad<{ id?: string; version?: string }>(() => (online || dev.data?.refused) && protocol >= 59 ? rpc(id, "daemon.updateRequest") : Promise.resolve({}), [id, online, protocol], 5000);
  const cliRequest = asks.data?.id;
  useEffect(() => { const f = (e: Event) => { if ((e as CustomEvent).detail === id) void asks.reload(); }; addEventListener("doroko:update", f); return () => removeEventListener("doroko:update", f); }, [id]);
  const [picking, setPicking] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [updating, setUpdating] = useState(0); // time the update was requested; the device restarts, so this shows "Updating…" until its version changes
  useEffect(() => { setUpdating(0); }, [dev.data?.version]);
  useEffect(() => { if (!updating) return; const t = setTimeout(() => setUpdating(0), 4 * 60_000); return () => clearTimeout(t); }, [updating]);

  const updateDaemon = async (force = false, cliRequest?: string) => {
    try {
      // the approval names exactly the signed release the server offers now; the device checks both before it installs anything
      const res = await fetch(BASE + "release.sig.json", { cache: "no-store" });
      const signed: unknown = res.ok ? await res.json() : null;
      if (!validateSignedReleaseShape(signed)) throw new Error("There is no signed release here to install.");
      if (signed.manifest.version !== dev.data?.latest) throw new Error("The release changed. Refresh the device page.");
      const approval = await approveUpdate(id, signed, cliRequest);
      if (cliRequest) {
        await rpc(id, "daemon.update", { approval, cliRequest });
        toast("Approved. Check the terminal for progress.");
        void asks.reload();
        return;
      }
      if (!dev.data?.online && !dev.data?.refused) {
        holdApproval(approval);
        toast("Approved. This browser sends it when the device is back.");
        dev.reload();
        return;
      }
      const r = await rpc<{ updating: boolean; to?: string; reason?: string }>(id, "daemon.update", { force, approval });
      if (r.updating) { setUpdating(Date.now()); toast(`Updating to v${r.to}. The device restarts and reconnects shortly.`); }
      else toast(r.reason ? r.reason.charAt(0).toUpperCase() + r.reason.slice(1) : "Nothing to update");
    } catch (e) { toast((e as Error).message, true); }
  };

  const removeWs = async (w: Ws) => {
    if (!confirm(`Remove "${w.name}" from Doroko? Files on disk are not touched.`)) return;
    try { await rpc(id, "ws.remove", { ws: w.id }); wss.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  const rename = async (n: string) => {
    try { await setShared(id, [{ field: "name", value: n }]); setRenaming(false); void dev.reload(); }
    catch (e) { toast((e as Error).message, true); }
  };
  const uninstallDevice = async () => {
    if (!dev.data) return;
    if (!dev.data.online) { toast("The device is offline, so it cannot be uninstalled remotely. Use Remove from account, or run `doroko uninstall` on it.", true); return; }
    if (!confirm(`Uninstall Doroko from "${dev.data.name}"? This stops the daemon and removes it, its settings and its logs from that machine, and removes the device from the dashboard. Your repos are not touched.${await lastCopyWarning(id)}`)) return;
    const { hasRoot } = await localState();
    try { await rpc(id, "daemon.uninstall"); } catch (e) { toast((e as Error).message, true); return; }
    // it tells the others itself; its key is taken out of the account here, or by the next browser that holds the account key
    if (hasRoot) await takeOut().catch(() => {});
    toast("Doroko is being removed from the device");
    go(["devices"]);
  };
  /** Its key on the account's list of removed ones, which every browser and device checks; and out of the server's sight. */
  const takeOut = async () => {
    const pk = dev.data?.pk, others = ((await api<Device[]>("/api/devices")).data ?? []).filter((d) => d.online && d.id !== id && d.shared).map((d) => d.id);
    if (pk && dev.data?.member !== false) void pushRevocations(await revoke([pk]), others);
    await api(`/api/devices/${id}`, "DELETE").catch(() => {});
  };
  const forceRemove = async () => {
    if (!dev.data) return;
    if (dev.data.member !== false && !(await localState()).hasRoot) { toast("Removing a device takes the account key. Do it in the browser that holds it, or enter your recovery code in Account first.", true); return; }
    const note = dev.data.online ? "It is disconnected now." : "It is offline and finds out when it next connects.";
    if (!confirm(`Remove "${dev.data.name}" from your account? Your browsers and other devices stop accepting it for good. ${note} The software stays on the machine until you run \`doroko uninstall\` there. To use it again, add it like a new device.${await lastCopyWarning(id)}`)) return;
    try { await takeOut(); } catch (e) { toast((e as Error).message, true); return; }
    toast("Device removed");
    go(["devices"]);
  };

  if (dev.loading && !dev.data) return <><Header title="Device" showBack /><Spinner /></>;
  if (!dev.data) return <><Header title="Device" showBack /><div class="page"><ErrorBox msg="Device not found." /></div></>;
  const d = dev.data;
  const installed = agents.data?.filter((a) => a.installed).length ?? 0;
  return (
    <>
      <Header title={d.name} sub={`${d.os}/${d.arch} · v${d.version || "?"}`} showBack>
        {d.online && <LocalBadge dev={d.id} verify />}
        <Badge tone={d.online ? "ok" : "neutral"}><Dot on={d.online} />{d.online ? "Online" : "Offline"}</Badge>
        <IconButton icon="pencil" label="Rename device" onClick={() => setRenaming(true)} />
      </Header>
      <div class="page wide">
        {!d.online && !d.refused && <Notice tone="warn">Offline{d.last_seen ? ` since ${ago(d.last_seen)}` : ""}. It reconnects automatically; workspaces and agents load once it is back.</Notice>}

        {cliRequest ? (
          <Notice tone="warn" action={<Button sm primary onClick={() => updateDaemon(false, cliRequest)}>Approve v{d.latest}</Button>}>
            A terminal requested {d.version === d.latest ? "a reinstall of" : "an update to"} <b>v{d.latest}</b>. Approve only if you recognize request <code>{cliRequest.slice(0, 8)}</code> on this device.
          </Notice>
        ) : (d.freshness === "outdated" || d.refused) && (
          <Notice tone="warn" action={canUpdateRemotely(d) && !d.approved && <Button sm primary disabled={!!updating} onClick={() => updateDaemon(d.freshness !== "outdated")}>{updating ? "Updating…" : `Approve v${d.latest}`}</Button>}>
            {updating ? <>Updating to v{d.latest}… the device will restart and reconnect.</> : <>This device runs daemon <b>v{d.version || "?"}</b>; <b>v{d.latest}</b> is available.</>}
            {!updating && !canUpdateRemotely(d) && <> It is too old to update from here. Run <code>doroko uninstall</code> on it, then add it again.</>}
            {!updating && canUpdateRemotely(d) && (d.approved ? <> You approved it: the device installs it when it is back and Doroko is open in this browser.</>
              : d.refused ? <> It must update before you can use it, and waits for your approval.</>
              : <> It installs only once you approve it here.</>)}
          </Notice>
        )}
        {(d.freshness === "ahead" || d.protocolAhead) && (
          <Notice tone="accent">This device runs a newer daemon (v{d.version}, protocol {d.protocol}) than {STATIC ? "the latest release" : "the server"} (v{d.latest}).{!STATIC && " Update the server to match."}</Notice>
        )}


        <Stats>
          <Stat label="Status"><Dot on={d.online} />{d.online ? "Online" : "Offline"}</Stat>
          <Stat label="Workspaces">{d.online ? (wss.data?.length ?? "…") : "–"}</Stat>
          <Stat label="Agents">{d.online ? (agents.data ? `${installed} of ${agents.data.length}` : "…") : "–"}</Stat>
          <Stat label="Connection"><span class="stack tight"><ConnectionRoute id={id} online={d.online} />{d.online && <MetLine id={id} />}{d.online && <SpeedLine id={id} />}</span></Stat>
          <Stat label="Daemon">v{d.version || "?"}{cliRequest ? <Badge tone="warn">CLI update requested</Badge> : d.freshness === "outdated" && <Badge tone="warn">Update</Badge>}</Stat>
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

            <Section title="Agents" action={online && protocol >= 4 && <Button sm disabled={usage.busy} onClick={() => void usages.refresh()}>{usage.busy ? "Checking…" : "Refresh usage"}</Button>}>
              {agents.error && <ErrorBox msg={agents.error} retry={agents.reload} />}
              {online && protocol < 4 && <Notice tone="warn">Update this daemon to protocol 4 to read CLI usage and run Antigravity sessions.</Notice>}
              {online && protocol >= 4 && protocol < 5 && <Notice tone="accent">Update this daemon to protocol 5 to load CLI model catalogs and choose a model or reasoning level in the Agent tab.</Notice>}
              {usage.error && <ErrorBox msg={usage.error} retry={() => void usages.refresh()} />}
              {agents.data && (
                <div class="list">
                  {agents.data.map((a) => (
                    <Disclosure flat key={a.id} icon="agent" title={a.name}
                      meta={<><span class="small">{a.installed ? (a.version.replace(/\s*\(.*\)/, "") || "installed") : "not found"}</span>{a.installed && a.sessions === false && <Badge>Detection only</Badge>}<Badge tone={a.installed ? "ok" : "neutral"}>{a.installed ? "Installed" : "Missing"}</Badge></>}>
                      {a.installed ? (
                        <div class="stack tight">
                          {protocol >= 4 && <UsageDetails usage={usage.list?.find((u) => u.id === a.id)} loading={usage.busy} />}
                          <dl class="kv"><dt>Version</dt><dd>{a.version || "unknown"}</dd><dt>Path</dt><dd class="mono">{a.path}</dd><dt>Configured</dt><dd>{a.hasConfig ? "Yes (has been run on this device)" : "Not yet"}</dd>{a.note && <><dt>Sessions</dt><dd>{a.note}</dd></>}</dl>
                        </div>
                      ) : <p class="faint small">Not detected on this device (PATH and common install locations were searched).</p>}
                    </Disclosure>
                  ))}
                </div>
              )}
              <p class="faint xs">The device checks usage by itself every few minutes. <a href={href(["usage"])}>See all devices</a>. Run full-access sessions from a workspace's Agent tab.</p>
            </Section>

            {protocol >= 20 && <TunnelsSection id={id} online={d.online} />}

            <Editors id={id} online={online} protocol={protocol} />

            <Section title="Agent tools" action={<LinkButton href={href(["d", id, "tools"])}>Open</LinkButton>}>
              {protocol < 17 ? <Notice tone="warn">Update this daemon to give agents questions, notifications, the calendar and your own tools.</Notice> : (
                <div class="list">
                  <a class="item item-link" href={href(["d", id, "tools"])}><span class="item-lead"><Icon name="tool" size={16} /><span class="item-main"><span class="item-title">Tools & skills</span><span class="item-sub">Scripts, web requests and instructions agents can use</span></span></span><Icon name="chevron-right" size={16} /></a>
                  <a class="item item-link" href={href(["calendar"])}><span class="item-lead"><Icon name="calendar" size={16} /><span class="item-main"><span class="item-title">Calendar</span><span class="item-sub">Agent tasks at a set time, once or repeating, on every device</span></span></span><Icon name="chevron-right" size={16} /></a>
                </div>
              )}
            </Section>
          </div>

          <aside class="stack">
            <Disclosure icon="info" title="Device details" defaultOpen={typeof matchMedia === "function" && matchMedia("(min-width: 1000px)").matches}>
              <dl class="kv">
                <dt>Name</dt><dd>{d.name}</dd>
                <dt>System</dt><dd>{d.os}/{d.arch}</dd>
                <dt>Daemon</dt><dd>v{d.version || "?"} <span class="faint">(protocol {d.protocol ?? 1})</span></dd>
                {(!STATIC || d.latest) && <><dt>{STATIC ? "Latest release" : "Server offers"}</dt><dd>v{d.latest || "?"}</dd></>}
                <dt>Last seen</dt><dd>{d.online ? "now" : d.last_seen ? ago(d.last_seen) + " ago" : "not known"}</dd>
                <dt>ID</dt><dd class="mono">{d.id}</dd>
                <dt>Encryption key</dt><dd>{d.fingerprint ? <><span class="mono">{d.fingerprint}</span><span class="faint xs"> · compare with <span class="mono">doroko fingerprint</span> on the device. Agents on your devices use it for end-to-end encrypted messages and commands.</span></> : <span class="faint">none yet (update the device)</span>}</dd>
              </dl>
            </Disclosure>
            <Disclosure icon="terminal" title="Daemon log"><LogPreview id={id} /></Disclosure>
            <Disclosure icon="settings" title="Manage device">
              <div class="stack tight">
                <Button block icon="pencil" onClick={() => setRenaming(true)}>Rename</Button>
                <Button block icon="check" disabled={!(d.online || d.refused) || !canUpdateRemotely(d) || !!updating || !!cliRequest} onClick={() => updateDaemon(d.freshness === "current")}>
                  {d.freshness === "current" ? "Reinstall daemon" : "Update daemon"}
                </Button>
                <Button block danger icon="power" onClick={uninstallDevice} disabled={!d.online}>Uninstall from device</Button>
                <Button block danger ghost icon="trash" onClick={forceRemove}>Remove from account</Button>
              </div>
              <p class="faint xs"><span class="bold">Uninstall</span> removes Doroko from the machine itself (it must be online). <span class="bold">Remove from account</span> works even when it is offline: your browsers and other devices stop accepting it right away. The device learns about it when it next connects (<code>doroko status</code> shows it) and can finish with <code>doroko uninstall</code>.</p>
            </Disclosure>
          </aside>
        </div>
      </div>
      {picking && <AddWorkspace devId={id} onClose={() => setPicking(false)} onAdded={wss.reload} />}
      {renaming && <RenameSheet current={d.name} onClose={() => setRenaming(false)} onSave={rename} />}
    </>
  );
}
