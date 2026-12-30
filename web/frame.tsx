import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useToasts } from "./api.ts";
import { STATIC } from "./build.ts";
import { Icon, Logo } from "./icons.tsx";
import { useFlag } from "./prefs.ts";
import { type Route, href } from "./router.ts";
import { TopBar, useRelayed } from "./topbar.tsx";
import { ErrorBoundary, Sheet } from "./ui.tsx";

/**
 * What is around every page: the navigation, the top bar and the lines that say something is wrong with the connection. The app has it, and
 * so does the sample of the app on the first page (web/demo/main.tsx).
 */
export function Frame({ route, user, unread, online, connected, everConnected, away, onSearch, children }: {
  route: Route; user: string; unread: number; online: boolean; connected: boolean; everConnected: boolean; away: boolean; onSearch: () => void; children: ComponentChildren;
}) {
  const [a] = route.parts;
  const onAccount = a === "account";
  const onTerminal = a === "terminal";
  const onDesktop = a === "desktop";
  const onBrowser = a === "browser";
  const onChats = !a || a === "inbox" || a === "new" || a === "c";
  const onCalendar = a === "calendar";
  const onUsage = a === "usage", onLearn = a === "learn", onPersonas = a === "personalities";
  const [more, setMore] = useState(false);
  useEffect(() => setMore(false), [route]);
  const [slow, setSlow] = useState(false); // connecting usually takes less than anyone would read
  useEffect(() => { const t = setTimeout(() => setSlow(true), 1500); return () => clearTimeout(t); }, []);
  const relayed = useRelayed();
  const [wide, setWide] = useFlag("nav-wide", false); // desktop: icons only (default) or icons with names
  const tip = (t: string) => (wide ? {} : { title: t });
  return (
    <div class={"app" + (wide ? "" : " nav-icons")}>
      <nav class="nav" aria-label="Main">
        <div class="brand nav-brand"><Logo size={24} /><span class="nav-brand-text">Doroko</span></div>
        <a class="nav-link" href={href([])} {...tip("Chats")} aria-current={onChats ? "page" : undefined} aria-label={unread ? `Chats, ${unread} unread notifications` : undefined}><span class="nav-ico"><Icon name="message" size={20} />{unread > 0 && <span class="nav-badge">{unread > 99 ? "99+" : unread}</span>}</span><span>Chats</span></a>
        <a class="nav-link" href={href(["devices"])} {...tip("Devices")} aria-current={!onChats && !onAccount && !onTerminal && !onDesktop && !onBrowser && !onCalendar && !onLearn && !onPersonas && !onUsage ? "page" : undefined}><Icon name="monitor" size={20} /><span>Devices</span></a>
        <a class="nav-link" href={href(["calendar"])} {...tip("Calendar")} aria-current={onCalendar ? "page" : undefined}><Icon name="calendar" size={20} /><span>Calendar</span></a>
        <a class="nav-link" href={href(["terminal"])} {...tip("Remote shell")} aria-current={onTerminal ? "page" : undefined}><Icon name="terminal" size={20} /><span><span class="nav-label-short">Shell</span><span class="nav-label-long">Remote shell</span></span></a>
        <a class="nav-link nav-wide" href={href(["learn"])} {...tip("Learning")} aria-current={onLearn ? "page" : undefined}><Icon name="mentor" size={20} /><span>Learning</span></a>
        <a class="nav-link nav-wide" href={href(["personalities"])} {...tip("Agents")} aria-current={onPersonas ? "page" : undefined}><Icon name="smile" size={20} /><span>Agents</span></a>
        <a class="nav-link nav-wide" href={href(["usage"])} {...tip("Usage and limits")} aria-current={onUsage ? "page" : undefined}><Icon name="gauge" size={20} /><span>Usage</span></a>
        <a class="nav-link nav-wide" href={href(["browser"])} {...tip("Browser")} aria-current={onBrowser ? "page" : undefined}><Icon name="globe" size={20} /><span>Browser</span></a>
        <a class="nav-link nav-wide" href={href(["desktop"])} {...tip("Desktop")} aria-current={onDesktop ? "page" : undefined}><Icon name="desktop" size={20} /><span>Desktop</span></a>
        <a class="nav-link nav-wide" href={href(["account"])} {...tip("Account")} aria-current={onAccount ? "page" : undefined}><Icon name="user" size={20} /><span>Account</span></a>
        <button type="button" class="nav-link nav-search" aria-label="Search (Ctrl+K)" {...tip("Search (Ctrl+K)")} onClick={onSearch}><Icon name="search" size={20} /><span>Search</span><kbd class="nav-kbd">Ctrl K</kbd></button>
        <button type="button" class="nav-link nav-more" aria-haspopup="dialog" aria-current={onDesktop || onBrowser || onAccount || onLearn || onPersonas || onUsage ? "page" : undefined} onClick={() => setMore(true)}><Icon name="more" size={20} /><span>More</span></button>
        <a class="nav-foot" href={href(["account"])} aria-current={onAccount ? "page" : undefined} {...tip("Account and settings")}><span class="nav-avatar" aria-hidden="true">{(user[0] ?? "?").toUpperCase()}</span><span class="truncate">{user.slice(0, 12)}</span></a>
      </nav>
      <main class="main"><TopBar route={route} connected={connected} away={away} online={online} wide={wide} onToggleNav={() => setWide(!wide)} />{online && !STATIC && !connected && (everConnected || away || slow) && <div class="offline" role="status"><Icon name="alert" size={16} /> {away ? "Server unreachable · working with your devices and saved data" : everConnected ? "Reconnecting…" : "Connecting… Showing what is saved in this browser."}</div>}{online && connected && relayed && <a class="offline" href={href(relayed.ids.length === 1 ? ["d", relayed.ids[0]!] : ["devices"])} title={relayed.title}><Icon name="globe" size={16} /> {relayed.label}</a>}{!online && <div class="offline" role="status"><Icon name="alert" size={16} /> Offline · showing saved data</div>}<ErrorBoundary reset={route.parts.join("/")}>{children}</ErrorBoundary></main>
      {more && <Sheet title="More" onClose={() => setMore(false)}>
        <div class="menu-list">
          <a class="menu-item" href={href(["learn"])}><Icon name="mentor" size={18} /><span>Learning</span></a>
          <a class="menu-item" href={href(["personalities"])}><Icon name="smile" size={18} /><span>Agents</span></a>
          <a class="menu-item" href={href(["usage"])}><Icon name="gauge" size={18} /><span>Usage and limits</span></a>
          <a class="menu-item" href={href(["browser"])}><Icon name="globe" size={18} /><span>Remote browser</span></a>
          <a class="menu-item" href={href(["desktop"])}><Icon name="desktop" size={18} /><span>Remote desktop</span></a>
          <a class="menu-item" href={href(["account"])}><Icon name="user" size={18} /><span>Account</span></a>
        </div>
      </Sheet>}
    </div>
  );
}

export function Toasts() {
  const list = useToasts();
  return <div class="toasts" aria-live="polite">{list.map((t) => <div class={"toast" + (t.bad ? " toast-bad" : "")} key={t.id}>{t.msg}</div>)}</div>;
}
