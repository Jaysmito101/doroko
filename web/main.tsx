import { SaveRecoveryFile, lastCopyWarning } from "./recoveryui.tsx";
import { clearIdentity, savedIdentity } from "./accountkey.ts";
import { clearChatCache } from "./chats-cache.ts";
import { forgetApprovals } from "./approvals.ts";
import { closeAllChannels } from "./rtcrpc.ts";
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { AccountPage } from "./account.tsx";
import { restoreAccount } from "./api.ts";
import { DevicePage, DevicesPage } from "./devices.tsx";
import { Logo } from "./icons.tsx";
import { Login } from "./login.tsx";
import { finishLocalCheck } from "./local-proof.ts";
import { LogsPage } from "./logs.tsx";
import { Frame, Toasts } from "./frame.tsx";
import { KeyGate } from "./keygate.tsx";
import { useBrowserApprovals } from "./browserpairui.tsx";
import { Palette } from "./palette.tsx";
import { href, useRoute } from "./router.ts";
import { sawPage } from "./usage.ts";
import { chordTarget, isTyping } from "./shortcuts.ts";
import { applyTheme } from "./theme.ts";
import { useLiveConnection } from "./live.ts";
import { BASE, STATIC } from "./build.ts";
import { Landing, LOGIN, wantsLogin } from "./landing.tsx";
import { WorkspacePage } from "./workspace.tsx";
import { CalendarPage } from "./calendar/page.tsx";
import { ChatsPage } from "./chats.tsx";
import { useInboxFeed } from "./inbox.tsx";
import { disablePush } from "./alerts.ts";
import { startTour } from "./tour.ts";
import { LearnPage } from "./learn.tsx";
import { PersonalitiesPage, usePersonaSync } from "./persona.tsx";
import { ToolsPage } from "./tools/page.tsx";
import type { ComponentType } from "preact";

applyTheme();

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
  const unread = useInboxFeed();
  usePersonaSync();
  const online = useOnline();
  const { connected, everConnected, away } = useLiveConnection();
  const [searching, setSearching] = useState(false);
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
    <>
      <Frame route={route} user={user} unread={unread} online={online} connected={connected} everConnected={everConnected} away={away} onSearch={() => setSearching(true)}>{page}</Frame>
      {searching && <Palette route={route} onClose={() => setSearching(false)} />}
      {!everConnected && !away && <Connecting />}
      <Toasts />
    </>
  );
}

function App() {
  const route = useRoute();
  const [user, setUser] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [ready, setReady] = useState(false);
  const [backup, setBackup] = useState("");
  const [known, setKnown] = useState(false); // this browser has an account, signed out or not: it needs no introduction
  const created = async (code: string) => {
    const account = await restoreAccount();
    if (!account) throw new Error("Browser authorization failed");
    setBackup(code);
    setUser(account);
  };
  useEffect(() => {
    const channel = new BroadcastChannel("doroko-identity");
    channel.onmessage = () => location.reload();
    void restoreAccount().then(async account => {
      if (!account) setKnown(!!await savedIdentity().catch(() => undefined));
      setUser(account);
      setReady(true);
    }).catch(() => setOffline(true));

    const un = () => { setBackup(""); setKnown(true); setUser(null); };
    addEventListener("doroko:unauth", un);
    return () => { channel.close(); removeEventListener("doroko:unauth", un); };
  }, []);
  useEffect(() => { // signed in: that page is behind them
    if (user && location.hash === LOGIN) { history.replaceState(null, "", href([])); dispatchEvent(new HashChangeEvent("hashchange")); }
  }, [user]);
  useEffect(() => {
    if (!offline) return;
    const retry = () => location.reload();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [offline]);
  if (offline) return <main class="main"><h1>Doroko</h1><p>Offline. Reconnect to verify your identity and access your devices.</p>
    <button onClick={() => location.reload()}>Retry</button></main>;
  if (!ready) return null;
  if (!user && !known && !wantsLogin(location.hash)) return <Landing />;
  const out = async () => {
    if (!confirm("Forget this browser’s keys? To sign in again you need another trusted browser, or your recovery code with one of your devices or your recovery file." + await lastCopyWarning())) return;
    await Promise.race([disablePush(), new Promise((r) => setTimeout(r, 4000))]); // while this browser may still tell your devices
    await clearIdentity();
    closeAllChannels();
    await clearChatCache(); forgetApprovals();
    const channel = new BroadcastChannel("doroko-identity");
    channel.postMessage("logout");
    channel.close();
    location.replace(BASE);
  };
  return user ? <KeyGate onLogout={out}>
    <Shell user={user} onLogout={out} />
    {backup && <aside class="toasts"><div class="toast" style={{ pointerEvents: "auto", maxWidth: "min(440px, 100%)" }}>
      <details style={{ minWidth: 0 }}><summary>Save recovery code and file</summary>
        <p>The code disappears on reload. To get back in you need it and a copy of your account: from one of your devices, or from the file. Keep the two apart.</p>
        <div class="mono recovery-code" style={{ color: "var(--text)" }}>{backup}</div>
        <SaveRecoveryFile />
      </details>
      <button onClick={() => { setBackup(""); void startTour(); }}>Dismiss</button>
    </div></aside>}
  </KeyGate> : <><Login onCreated={created} /><Toasts /></>;
}

if ("serviceWorker" in navigator && window.isSecureContext) {
  void navigator.serviceWorker.register(BASE + "sw.js", { updateViaCache: "none" }).catch(e => console.warn("Offline dashboard unavailable", e));
}

// A page host cannot send the header that keeps other sites from framing this one, as Doroko's server does. So it does not open in a frame.
if (STATIC && window.top !== window) document.body.textContent = "Open Doroko in a tab of its own.";
else if (!finishLocalCheck()) render(<App />, document.getElementById("app")!);
