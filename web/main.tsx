import { SaveRecoveryFile, lastCopyWarning } from "./recoveryui.tsx";
import { clearIdentity, savedIdentity } from "./accountkey.ts";
import { clearChatCache } from "./chats-cache.ts";
import { forgetApprovals } from "./approvals.ts";
import { closeAllChannels } from "./rtcrpc.ts";
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { restoreAccount } from "./api.ts";
import { finishLocalCheck } from "./local-proof.ts";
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
import { LOGIN, wantsLogin } from "./welcome.ts";
import { ChatsPage } from "./chats.tsx";
import { useInboxFeed } from "./inbox.tsx";
import { disablePush } from "./alerts.ts";
import { startTour } from "./tour.ts";
import { PersonalitiesPage, usePersonaSync } from "./persona.tsx";
import { lazy } from "./lazy.tsx";

// Only the chats are here from the start; everything else comes when it is opened.
const AccountPage = lazy(() => import("./account.tsx").then((m) => m.AccountPage));
const LogsPage = lazy(() => import("./logs.tsx").then((m) => m.LogsPage));
const WorkspacePage = lazy(() => import("./workspace.tsx").then((m) => m.WorkspacePage));
const CalendarPage = lazy(() => import("./calendar/page.tsx").then((m) => m.CalendarPage));
const LearnPage = lazy(() => import("./learn.tsx").then((m) => m.LearnPage));
const ToolsPage = lazy(() => import("./tools/page.tsx").then((m) => m.ToolsPage));
const DevicePage = lazy(() => import("./devices.tsx").then((m) => m.DevicePage));
const DevicesPage = lazy(() => import("./devices.tsx").then((m) => m.DevicesPage));
const RemoteShellPage = lazy(() => import("./terminal.tsx").then((m) => m.RemoteShellPage));
const RemoteDesktopPage = lazy(() => import("./remote-desktop.tsx").then((m) => m.RemoteDesktopPage));
const BrowserPage = lazy(() => import("./browser.tsx").then((m) => m.BrowserPage));
const UsagePage = lazy(() => import("./usagepage.tsx").then((m) => m.UsagePage));
const DesignPage = lazy(() => import("./design.tsx").then((m) => m.DesignPage));
const Login = lazy(() => import("./login.tsx").then((m) => m.Login));
const Landing = lazy(() => import("./landing.tsx").then((m) => m.Landing));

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

function Shell({ user, onLogout }: { user: string; onLogout: () => void }) {
  const route = useRoute();
  const [a, b, c, d] = route.parts;
  useEffect(() => sawPage(route), [route]);
  const browserRequests = useBrowserApprovals();
  let page;
  if (a === "account") page = <AccountPage onLogout={onLogout} browserRequests={browserRequests} />;
  else if (a === "terminal") page = <RemoteShellPage />;
  else if (a === "browser") page = <BrowserPage />;
  else if (a === "desktop") page = <RemoteDesktopPage />;
  else if (a === "d" && b && c === "w" && d) page = <WorkspacePage key={b + d} devId={b} wsId={d} tab={route.parts[4] ?? "files"} route={route} />;
  else if (a === "c" || a === "new") page = <ChatsPage route={route} />;
  else if (a === "devices") page = <DevicesPage />;
  else if (a === "inbox") page = <ChatsPage route={route} />;
  else if (a === "calendar") page = <CalendarPage view={route.q.get("view") ?? "agenda"} />;
  else if (a === "learn") page = <LearnPage route={route} />;
  else if (a === "usage") page = <UsagePage />;
  else if (a === "design") page = <DesignPage part={route.q.get("part") ?? undefined} />;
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
  // The app opens from its saved copy (web/sw.js). A newer one that arrives while nothing has been touched yet is taken at once; later, at the next opening.
  let untouched = !!navigator.serviceWorker.controller;
  for (const e of ["pointerdown", "keydown", "input"]) addEventListener(e, () => { untouched = false; }, { capture: true, once: true, passive: true });
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (untouched && performance.now() < 20_000) { untouched = false; location.reload(); } });
  void navigator.serviceWorker.register(BASE + "sw.js", { updateViaCache: "none" }).catch(e => console.warn("Offline dashboard unavailable", e));
}

// A page host cannot send the header that keeps other sites from framing this one, as Doroko's server does. So it does not open in a frame.
if (STATIC && window.top !== window) document.body.textContent = "Open Doroko in a tab of its own.";
else if (!finishLocalCheck()) render(<App />, document.getElementById("app")!);
