import { STATIC } from "./build.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import { REFRESH_EVENT, api, rpc, useLoad } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { type Route, href } from "./router.ts";
import { TOPBAR_SLOT, setTopbarLabels } from "./ui.tsx";
import { metText } from "./meetui.tsx";
import { onRtcChange, relayedDevices, rtcInfo, rtcSpeed, rtcSpeedTest, type RtcInfo } from "./rtcrpc.ts";

// The workspace page reports its branch here, for the breadcrumb.
let branch = "";
const subs = new Set<() => void>();
const publish = (b: string) => { branch = b; for (const f of subs) f(); };
export function useTopbarBranch(b: string | undefined) {
  useEffect(() => { publish(b ?? ""); return () => publish(""); }, [b]);
}
function useBranch() {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); subs.add(f); return () => { subs.delete(f); }; }, []);
  return branch;
}

const SECTION: Record<string, [IconName, string]> = {
  "": ["message", "Chats"], c: ["message", "Chats"], new: ["message", "Chats"], inbox: ["message", "Chats"], devices: ["monitor", "Devices"],
  calendar: ["calendar", "Calendar"], learn: ["mentor", "Learning"], personalities: ["smile", "Agents"], usage: ["gauge", "Usage"], terminal: ["terminal", "Remote shell"], browser: ["globe", "Browser"], desktop: ["desktop", "Remote desktop"],
  account: ["user", "Account"], design: ["list", "Design system"],
};
type Crumb = { icon: IconName; label: string; href?: string; menu?: boolean };

/**
 * Desktop: one bar across the top. Left, where you are (device / workspace / branch, or the section); right, the connection, refresh,
 * the side panel, notifications and your account. Phones keep each page's own header.
 */
export function TopBar({ route, connected, away, online, wide, onToggleNav }: {
  route: Route; connected: boolean; /** The server cannot be reached; the devices may be. */ away: boolean; online: boolean; wide: boolean; onToggleNav: () => void;
}) {
  const [a = "", dev = "", c = "", ws = ""] = route.parts;
  const onDevice = a === "d" && !!dev;
  const devices = useLoad(async () => { const r = await api<{ id: string; name: string; online: boolean }[]>("/api/devices"); return r.ok ? r.data : []; }, [], 0, (e) => e.t === "online");
  const wsList = useLoad(async () => (onDevice && c === "w" ? await rpc<{ id: string; name: string }[]>(dev, "ws.list").catch(() => []) : []), [onDevice ? dev : "", c === "w"]);
  const br = useBranch();
  const crumbs: Crumb[] = [];
  if (onDevice) {
    crumbs.push({ icon: "drive", label: devices.data?.find((d) => d.id === dev)?.name ?? "Device", href: href(["d", dev]) });
    if (c === "w" && ws) {
      crumbs.push({ icon: "folder", label: wsList.data?.find((w) => w.id === ws)?.name ?? "Workspace", href: href(["d", dev, "w", ws]) });
      if (br) crumbs.push({ icon: "branch", label: br, href: href(["d", dev, "w", ws, "git"], { g: "branches" }), menu: true });
    } else if (c === "tools") crumbs.push({ icon: "tool", label: "Agent tools" });
    else if (c === "logs") crumbs.push({ icon: "list", label: "Daemon log" });
  } else {
    const [icon, label] = SECTION[a] ?? SECTION[""]!;
    crumbs.push({ icon, label });
  }
  const labels = crumbs.map((x) => x.label).join("\n");
  useEffect(() => setTopbarLabels(labels.split("\n")), [labels]); // a page title the breadcrumb already shows is not repeated
  const [state, stateLabel] = !online ? ["off", "Offline"] : connected ? ["ok", "Connected"] : STATIC ? ["warn", "Looking for your devices"] : ["warn", away ? "Server unreachable" : "Reconnecting"];
  return (
    <header class="topbar">
      <nav class="topbar-crumbs" aria-label="You are here">
        {crumbs.map((x, i) => (
          <span class="topbar-crumb" key={i}>
            {i > 0 && <span class="topbar-sep" aria-hidden="true">/</span>}
            {x.href && i < crumbs.length - (x.menu ? 0 : 1)
              ? <a href={x.href} class="topbar-link"><Icon name={x.icon} size={14} /><span class="truncate">{x.label}</span>{x.menu && <Icon name="chevron-down" size={12} />}</a>
              : <span class="topbar-link here" aria-current="page"><Icon name={x.icon} size={14} /><span class="truncate">{x.label}</span></span>}
          </span>
        ))}
      </nav>
      <div id={TOPBAR_SLOT} class="topbar-page" />
      <div class="topbar-actions">
        <ConnStatus state={state} label={stateLabel} devices={devices.data ?? []} />
        <button type="button" class="btn btn-ghost btn-icon" aria-label="Refresh" title="Refresh" onClick={() => dispatchEvent(new Event(REFRESH_EVENT))}><Icon name="refresh" size={16} /></button>
        <button type="button" class="btn btn-ghost btn-icon" aria-pressed={wide} aria-label={wide ? "Collapse the side panel" : "Expand the side panel"} title={wide ? "Collapse the side panel" : "Expand the side panel"} onClick={onToggleNav}><Icon name="sidebar" size={16} /></button>
      </div>
    </header>
  );
}

/** One device's link, in a few words: its path and round trip when open, otherwise what is happening. */
function linkText(online: boolean, i: RtcInfo): [tone: "ok" | "warn" | "bad" | "off", text: string] {
  if (!online) return ["off", "offline"];
  if (i.state === "open") return [(i.rtt !== undefined && i.rtt > 300) || i.route === "relay" || i.route === "server" ? "warn" : "ok", `${i.route === "relay" ? "TURN relay" : i.route === "server" ? "server relay" : i.route === "direct" ? "direct" : "connected"}${i.rtt !== undefined ? ` · ${i.rtt} ms` : ""}`];
  if (i.state === "connecting") return ["warn", i.error ? "retrying…" : "connecting…"];
  if (i.state === "failing") return ["bad", "can't reach"];
  return ["off", "not opened yet"];
}

/** Whether anything this tab does goes through a relay instead of straight to the device, in a few words. */
export function useRelayed(): { label: string; title: string; ids: string[] } | null {
  const [, tick] = useState(0);
  useEffect(() => onRtcChange(() => tick((n) => n + 1)), []);
  const list = relayedDevices();
  if (!list.length) return null;
  const server = list.some((d) => d.via === "server"), turn = list.some((d) => d.via === "relay");
  const label = server && turn ? "Via relays" : server ? "Via server relay" : "Via TURN relay";
  return { label, ids: list.map((d) => d.id), title: `${list.length === 1 ? "One device is" : `${list.length} devices are`} reached through ${server && turn ? "relays" : server ? "the Doroko server's relay" : "your TURN relay"}: no direct path was found yet. It cannot read the traffic, and Doroko keeps looking for a direct path.` };
}

/**
 * The server connection, and how this tab reaches each online device (a dot each). Open: every device with its path (direct or through the
 * TURN relay), round trip, or why it cannot be reached. "Connected" alone only ever meant the server.
 */
function ConnStatus({ state, label, devices }: { state: string; label: string; devices: { id: string; name: string; online: boolean }[] }) {
  const [, tick] = useState(0), [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => onRtcChange(() => tick((n) => n + 1)), []);
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => tick((n) => n + 1), 2000);
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away); document.addEventListener("keydown", esc);
    return () => { clearInterval(t); document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const relayed = useRelayed();
  const rows = devices.map((d) => ({ d, info: rtcInfo(d.id), link: linkText(d.online, rtcInfo(d.id)) }));
  const shown = rows.filter((r) => r.d.online);
  const bad = shown.filter((r) => r.link[0] === "bad").length;
  return (
    <div class="conn" ref={box}>
      <button type="button" class={`topbar-conn ${state}${bad ? " some-bad" : ""}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}
        title={`${state === "ok" ? "Server: live updates are on" : state === "off" ? "You are offline" : label === "Reconnecting" ? "Reconnecting to the server" : "Server unreachable: working with your devices and saved data"}${bad ? ` · ${bad} device${bad === 1 ? "" : "s"} unreachable` : ""}. Click for each device.`}>
        <span class="topbar-dot" aria-hidden="true" />{label.toLowerCase()}
        {shown.length > 0 && <span class="conn-devs" aria-hidden="true">{shown.map((r) => <i key={r.d.id} class={`conn-dev ${r.link[0]}`} />)}</span>}
        {relayed && <span class="conn-relayed" title={relayed.title}>{relayed.label}</span>}
      </button>
      {open && <div class="conn-pop" role="dialog" aria-label="Connections">
        <div class="conn-row"><span class={`conn-dev ${state === "ok" ? "ok" : state === "off" ? "off" : "warn"}`} /><b>Server</b><span class="conn-what">{state === "ok" ? "live updates on" : state === "off" ? "you are offline" : label === "Reconnecting" ? "reconnecting…" : "unreachable, trying again"}</span></div>
        {rows.map(({ d, info, link }) => (
          <div class="conn-row" key={d.id} title={info.error ?? metText(info.met)}>
            <span class={`conn-dev ${link[0]}`} /><a href={href(["d", d.id])} class="truncate" onClick={() => setOpen(false)}>{d.name}</a>
            <span class="conn-what">{link[1]}</span>
            {d.online && <SpeedLine id={d.id} />}
            {info.error && d.online && <span class="conn-err">{info.error.replace(/ \(the device could not be reached; retrying shortly\)$/, "")}</span>}
          </div>
        ))}
        <p class="conn-foot">Devices are reached directly from this browser, end-to-end encrypted. A relay (your TURN server, or Doroko's) is used only while there is no direct path, and cannot read anything. A device opens on first use.</p>
      </div>}
    </div>
  );
}

/** A device's measured speed and the button that measures it (never on its own: a test moves several megabytes). */
export function SpeedLine({ id }: { id: string }) {
  const sp = rtcSpeed(id);
  return (
    <span class="conn-speed">
      {sp?.running ? <span class="faint">testing…</span>
        : sp?.error ? <span class="err-text conn-speed-err" title={sp.error}>test failed: {sp.error.replace(/ \(the device could not be reached; retrying shortly\)$/, "").slice(0, 80)}</span>
        : sp?.down !== undefined ? <span title={`Measured ${new Date(sp.at).toLocaleTimeString()}, end to end through the encrypted direct connection`}>↓ {sp.down} Mbps · ↑ {sp.up} Mbps</span>
        : null}
      {!sp?.running && <button type="button" class="btn-link conn-test" onClick={() => void rtcSpeedTest(id)}>{sp?.down !== undefined || sp?.error ? "Test again" : "Test speed"}</button>}
    </span>
  );
}

