import { useEffect, useState } from "preact/hooks";
import { REFRESH_EVENT, api, rpc, useLoad } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { type Route, href } from "./router.ts";
import { TOPBAR_SLOT, setTopbarLabels } from "./ui.tsx";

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
  calendar: ["calendar", "Calendar"], terminal: ["terminal", "Remote shell"], browser: ["globe", "Browser"], desktop: ["desktop", "Remote desktop"],
  shares: ["image", "Shared assets"], account: ["user", "Account"],
};
type Crumb = { icon: IconName; label: string; href?: string; menu?: boolean };

/**
 * Desktop: one bar across the top. Left, where you are (device / workspace / branch, or the section); right, the connection, refresh,
 * the side panel, notifications and your account. Phones keep each page's own header.
 */
export function TopBar({ route, user, unread, connected, online, wide, onToggleNav }: {
  route: Route; user: string; unread: number; connected: boolean; online: boolean; wide: boolean; onToggleNav: () => void;
}) {
  const [a = "", dev = "", c = "", ws = ""] = route.parts;
  const onDevice = a === "d" && !!dev;
  const devices = useLoad(async () => { const r = await api<{ id: string; name: string }[]>("/api/devices"); return r.ok ? r.data : []; }, [], 0, (e) => e.t === "online");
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
  const [state, stateLabel] = !online ? ["off", "Offline"] : connected ? ["ok", "Connected"] : ["warn", "Reconnecting"];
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
        <span class={`topbar-conn ${state}`} role="status"><span class="topbar-dot" aria-hidden="true" />{stateLabel}</span>
        <button type="button" class="btn btn-ghost btn-icon" aria-label="Refresh" title="Refresh" onClick={() => dispatchEvent(new Event(REFRESH_EVENT))}><Icon name="refresh" size={16} /></button>
        <button type="button" class="btn btn-ghost btn-icon" aria-pressed={wide} aria-label={wide ? "Collapse the side panel" : "Expand the side panel"} title={wide ? "Collapse the side panel" : "Expand the side panel"} onClick={onToggleNav}><Icon name="sidebar" size={16} /></button>
        <a class="btn btn-ghost btn-icon topbar-bell" href={href(["inbox"])} aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"} title="Notifications"><Icon name="bell" size={16} />{unread > 0 && <span class="nav-badge">{unread > 99 ? "99+" : unread}</span>}</a>
        <a class="topbar-avatar" href={href(["account"])} aria-label={`Account (${user})`} title={user}>{(user[0] ?? "?").toUpperCase()}</a>
        <a class="btn btn-ghost btn-icon" href={onDevice ? href(["d", dev, "tools"]) : href(["account"])} aria-label={onDevice ? "Device settings and tools" : "Settings"} title={onDevice ? "Device settings and tools" : "Settings"}><Icon name="settings" size={16} /></a>
      </div>
    </header>
  );
}
