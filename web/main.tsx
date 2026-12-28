import { clearIdentity } from "./accountkey.ts";
import { clearChatCache } from "./chats-cache.ts";
import { closeAllChannels } from "./rtcrpc.ts";
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { AccountPage } from "./account.tsx";
import { restoreAccount, useToasts } from "./api.ts";
import { DevicePage, DevicesPage } from "./devices.tsx";
import { Icon, Logo } from "./icons.tsx";
import { Login } from "./login.tsx";
import { finishLocalCheck } from "./local-proof.ts";
import { LogsPage } from "./logs.tsx";
import { TopBar, useRelayed } from "./topbar.tsx";
import { KeyGate } from "./keygate.tsx";
import { useBrowserApprovals } from "./browserpairui.tsx";
import { Palette } from "./palette.tsx";
import { href, useRoute } from "./router.ts";
import { sawPage } from "./usage.ts";
import { SharedAssetsPage } from "./shared-assets.tsx";
import { chordTarget, isTyping } from "./shortcuts.ts";
import { useFlag } from "./prefs.ts";
import { applyTheme } from "./theme.ts";
import { useLiveConnection } from "./live.ts";
import { ErrorBoundary, Sheet } from "./ui.tsx";
import { WorkspacePage } from "./workspace.tsx";
import { CalendarPage } from "./calendar/page.tsx";
import { ChatsPage } from "./chats.tsx";
import { useInboxFeed } from "./inbox.tsx";
import { disablePush } from "./alerts.ts";
import { LearnPage } from "./learn.tsx";
import { PersonalitiesPage, usePersonaSync } from "./persona.tsx";
import { ToolsPage } from "./tools/page.tsx";
import type { ComponentType } from "preact";

applyTheme();

function Toasts() {
  const list = useToasts();
  return <div class="toasts" aria-live="polite">{list.map((t) => <div class={"toast" + (t.bad ? " toast-bad" : "")} key={t.id}>{t.msg}</div>)}</div>;
}

/** Whether this browser has a network connection (the browser's own best guess; it updates the moment the connection drops or returns). */
function useOnline() {
  const [on, setOn] = useState(() => typeof navigator === "undefined" || navigator.onLine !== false);
  useEffect(() => {
    const up = () => setOn(true), down = () => setOn(false);
    addEventListener("online", up); addEventListener("offline", down);
    return () => { removeEventListener("online", up); removeEventListener("offline", down); };
  }, []);
  return on;
}

/** Covers the app until the dashboard socket first connects: nothing live works before it, so nothing is shown half-loaded. */
function Connecting() {
  const [slow, setSlow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setSlow(true), 6000); return () => clearTimeout(t); }, []);
  return (
    <div class="connecting" role="status" aria-live="polite">
      <Logo size={40} />
      <span class="connecting-spin" aria-hidden="true" />
      <p>{slow ? "Still connecting to Doroko…" : "Connecting…"}</p>
      {slow && <button type="button" class="btn btn-sm" onClick={() => location.reload()}>Reload</button>}
    </div>
  );
}

function Shell({ user, onLogout }: { user: string; onLogout: () => void }) {
  const route = useRoute();
  const [a, b, c, d] = route.parts;
  useEffect(() => sawPage(route), [route]);
  const [RemoteShellPage, setRemoteShellPage] = useState<ComponentType | null>(null);
  const [RemoteDesktopPage, setRemoteDesktopPage] = useState<ComponentType | null>(null);
  const [BrowserPage, setBrowserPage] = useState<ComponentType | null>(null);
  useEffect(() => {
    if (a !== "terminal" || RemoteShellPage) return;
    let alive = true;
    void import("./terminal.tsx").then((module) => { if (alive) setRemoteShellPage(() => module.RemoteShellPage); });
    return () => { alive = false; };
  }, [a, RemoteShellPage]);
  useEffect(() => {
    if (a !== "desktop" || RemoteDesktopPage) return;
    let alive = true;
    void import("./remote-desktop.tsx").then((module) => { if (alive) setRemoteDesktopPage(() => module.RemoteDesktopPage); });
    return () => { alive = false; };
  }, [a, RemoteDesktopPage]);
  useEffect(() => {
    if (a !== "browser" || BrowserPage) return;
    let alive = true;
    void import("./browser.tsx").then((module) => { if (alive) setBrowserPage(() => module.BrowserPage); });
    return () => { alive = false; };
  }, [a, BrowserPage]);
  const browserRequests = useBrowserApprovals();
  let page;
  if (a === "account") page = <AccountPage onLogout={onLogout} browserRequests={browserRequests} />;
  else if (a === "shares") page = <SharedAssetsPage id={b} />;
  else if (a === "terminal") page = RemoteShellPage ? <RemoteShellPage /> : <p class="loading">Loading terminal…</p>;
  else if (a === "browser") page = BrowserPage ? <BrowserPage /> : <p class="loading">Loading browser…</p>;
  else if (a === "desktop") page = RemoteDesktopPage ? <RemoteDesktopPage /> : <p class="loading">Loading remote desktop…</p>;
  else if (a === "d" && b && c === "w" && d) page = <WorkspacePage key={b + d} devId={b} wsId={d} tab={route.parts[4] ?? "files"} route={route} />;
  else if (a === "c" || a === "new") page = <ChatsPage route={route} />;
  else if (a === "devices") page = <DevicesPage />;
  else if (a === "inbox") page = <ChatsPage route={route} />;
  else if (a === "calendar") page = <CalendarPage view={route.q.get("view") ?? "agenda"} />;
  else if (a === "learn") page = <LearnPage route={route} />;
  else if (a === "personalities") page = <PersonalitiesPage route={route} />;
  else if (a === "d" && b && c === "tools") page = <ToolsPage key={b} devId={b} tab={route.q.get("tab") ?? "tools"} />;
  else if (a === "d" && b && c === "logs") page = <LogsPage key={b} id={b} level={route.q.get("level") ?? undefined} />;
  else if (a === "d" && b) page = <DevicePage key={b} id={b} />;
  else page = <ChatsPage route={route} />;
  const onAccount = a === "account";
  const onShares = a === "shares";
  const onTerminal = a === "terminal";
  const onDesktop = a === "desktop";
  const onBrowser = a === "browser";
  const onChats = !a || a === "inbox" || a === "new" || a === "c";
  const onCalendar = a === "calendar";
  const onLearn = a === "learn", onPersonas = a === "personalities";
  const [more, setMore] = useState(false);
  useEffect(() => setMore(false), [route]);
  const unread = useInboxFeed();
  usePersonaSync();
  const online = useOnline();
  const { connected, everConnected, away } = useLiveConnection();
  const relayed = useRelayed();
  const [searching, setSearching] = useState(false);
  const [wide, setWide] = useFlag("nav-wide", false); // desktop: icons only (default) or icons with names
  const tip = (t: string) => (wide ? {} : { title: t });
  const parts = useRef(route.parts);
  parts.current = route.parts;
  useEffect(() => {
    let chord = 0; // set for a second after "g": the next key picks where to go
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); setSearching((v) => !v); return; }
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing || isTyping(document.activeElement) || document.querySelector(".palette, .sheet, .lightbox")) return;
      if (chord) {
        clearTimeout(chord); chord = 0;
        const to = chordTarget(e.key, parts.current);
        if (to) { e.preventDefault(); location.hash = to; }
        return;
      }
      if (e.key === "/") { e.preventDefault(); setSearching(true); }
      else if (e.key === "g") chord = window.setTimeout(() => { chord = 0; }, 1000);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);
  return (
    <div class={"app" + (wide ? "" : " nav-icons")}>
      <nav class="nav" aria-label="Main">
        <div class="brand nav-brand"><Logo size={24} /><span class="nav-brand-text">Doroko</span></div>
        <a class="nav-link" href={href([])} {...tip("Chats")} aria-current={onChats ? "page" : undefined} aria-label={unread ? `Chats, ${unread} unread notifications` : undefined}><span class="nav-ico"><Icon name="message" size={20} />{unread > 0 && <span class="nav-badge">{unread > 99 ? "99+" : unread}</span>}</span><span>Chats</span></a>
        <a class="nav-link" href={href(["devices"])} {...tip("Devices")} aria-current={!onChats && !onAccount && !onShares && !onTerminal && !onDesktop && !onBrowser && !onCalendar && !onLearn && !onPersonas ? "page" : undefined}><Icon name="monitor" size={20} /><span>Devices</span></a>
        <a class="nav-link" href={href(["calendar"])} {...tip("Calendar")} aria-current={onCalendar ? "page" : undefined}><Icon name="calendar" size={20} /><span>Calendar</span></a>
        <a class="nav-link" href={href(["terminal"])} {...tip("Remote shell")} aria-current={onTerminal ? "page" : undefined}><Icon name="terminal" size={20} /><span><span class="nav-label-short">Shell</span><span class="nav-label-long">Remote shell</span></span></a>
        <a class="nav-link nav-wide" href={href(["learn"])} {...tip("Learning")} aria-current={onLearn ? "page" : undefined}><Icon name="mentor" size={20} /><span>Learning</span></a>
        <a class="nav-link nav-wide" href={href(["personalities"])} {...tip("Agents")} aria-current={onPersonas ? "page" : undefined}><Icon name="smile" size={20} /><span>Agents</span></a>
        <a class="nav-link nav-wide" href={href(["browser"])} {...tip("Browser")} aria-current={onBrowser ? "page" : undefined}><Icon name="globe" size={20} /><span>Browser</span></a>
        <a class="nav-link nav-wide" href={href(["desktop"])} {...tip("Desktop")} aria-current={onDesktop ? "page" : undefined}><Icon name="desktop" size={20} /><span>Desktop</span></a>
        <a class="nav-link nav-wide" href={href(["shares"])} {...tip("Shared assets")} aria-current={onShares ? "page" : undefined}><Icon name="image" size={20} /><span><span class="nav-label-short">Shares</span><span class="nav-label-long">Shared assets</span></span></a>
        <a class="nav-link nav-wide" href={href(["account"])} {...tip("Account")} aria-current={onAccount ? "page" : undefined}><Icon name="user" size={20} /><span>Account</span></a>
        <button type="button" class="nav-link nav-search" aria-label="Search (Ctrl+K)" {...tip("Search (Ctrl+K)")} onClick={() => setSearching(true)}><Icon name="search" size={20} /><span>Search</span><kbd class="nav-kbd">Ctrl K</kbd></button>
        <button type="button" class="nav-link nav-more" aria-haspopup="dialog" aria-current={onDesktop || onBrowser || onShares || onAccount || onLearn || onPersonas ? "page" : undefined} onClick={() => setMore(true)}><Icon name="more" size={20} /><span>More</span></button>
        <a class="nav-foot" href={href(["account"])} aria-current={onAccount ? "page" : undefined} {...tip("Account and settings")}><span class="nav-avatar" aria-hidden="true">{(user[0] ?? "?").toUpperCase()}</span><span class="truncate">{user.slice(0, 12)}</span></a>
      </nav>
      <main class="main"><TopBar route={route} connected={connected} away={away} online={online} wide={wide} onToggleNav={() => setWide(!wide)} />{online && !connected && (everConnected || away) && <div class="offline" role="status"><Icon name="alert" size={16} /> {away ? "Server unreachable · working with your devices and saved data" : "Reconnecting…"}</div>}{online && connected && relayed && <a class="offline" href={href(relayed.ids.length === 1 ? ["d", relayed.ids[0]!] : ["devices"])} title={relayed.title}><Icon name="globe" size={16} /> {relayed.label}</a>}{!online && <div class="offline" role="status"><Icon name="alert" size={16} /> Offline · showing saved data</div>}<ErrorBoundary reset={route.parts.join("/")}>{page}</ErrorBoundary></main>
      {more && <Sheet title="More" onClose={() => setMore(false)}>
        <div class="menu-list">
          <a class="menu-item" href={href(["learn"])}><Icon name="mentor" size={18} /><span>Learning</span></a>
          <a class="menu-item" href={href(["personalities"])}><Icon name="smile" size={18} /><span>Agents</span></a>
          <a class="menu-item" href={href(["browser"])}><Icon name="globe" size={18} /><span>Remote browser</span></a>
          <a class="menu-item" href={href(["desktop"])}><Icon name="desktop" size={18} /><span>Remote desktop</span></a>
          <a class="menu-item" href={href(["shares"])}><Icon name="image" size={18} /><span>Shared assets</span></a>
          <a class="menu-item" href={href(["account"])}><Icon name="user" size={18} /><span>Account</span></a>
        </div>
      </Sheet>}
      {searching && <Palette route={route} onClose={() => setSearching(false)} />}
      {!everConnected && !away && <Connecting />}
      <Toasts />
    </div>
  );
}

function App() {
  const route = useRoute();
  const [user, setUser] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [ready, setReady] = useState(false);
  const [backup, setBackup] = useState("");
  const created = async (code: string) => {
    const account = await restoreAccount();
    if (!account) throw new Error("Browser authorization failed");
    setBackup(code);
    setUser(account);
  };
  useEffect(() => {
    const channel = new BroadcastChannel("doroko-identity");
    channel.onmessage = () => location.reload();
    void restoreAccount().then(account => {
      setUser(account);
      setReady(true);
    }).catch(() => setOffline(true));

    const un = () => { setBackup(""); setUser(null); };
    addEventListener("doroko:unauth", un);
    return () => { channel.close(); removeEventListener("doroko:unauth", un); };
  }, []);
  useEffect(() => {
    if (!offline) return;
    const retry = () => location.reload();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [offline]);
  if (offline) return <main class="main"><h1>Doroko</h1><p>Offline. Reconnect to verify your identity and access your devices.</p>
    <button onClick={() => location.reload()}>Retry</button></main>;
  if (!ready) return null;
  const out = async () => {
    if (!confirm("Forget this browser’s keys? You’ll need your recovery code or another owner browser to sign in again.")) return;
    await Promise.race([disablePush(), new Promise((r) => setTimeout(r, 4000))]); // while this browser may still tell your devices
    await clearIdentity();
    closeAllChannels();
    await clearChatCache();
    const channel = new BroadcastChannel("doroko-identity");
    channel.postMessage("logout");
    channel.close();
    location.replace("/");
  };
  return user ? <KeyGate onLogout={out}>
    <Shell user={user} onLogout={out} />
    {backup && <aside class="toasts"><div class="toast" style={{ pointerEvents: "auto", maxWidth: "min(440px, 100%)" }}>
      <details style={{ minWidth: 0 }}><summary>Save recovery code</summary>
        <p>Keep this private. It grants full access and disappears on reload.</p>
        <div class="mono recovery-code" style={{ color: "var(--text)" }}>{backup}</div>
      </details>
      <button onClick={() => setBackup("")}>Dismiss</button>
    </div></aside>}
  </KeyGate> : <><Login onCreated={created} /><Toasts /></>;
}

if ("serviceWorker" in navigator && window.isSecureContext) {
  void navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(e => console.warn("Offline dashboard unavailable", e));
}

if (!finishLocalCheck()) render(<App />, document.getElementById("app")!);
