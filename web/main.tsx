import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { AccountPage } from "./account.tsx";
import { api, setCsrf, useToasts } from "./api.ts";
import { DevicePage, DevicesPage } from "./devices.tsx";
import { Icon, Logo } from "./icons.tsx";
import { Login } from "./login.tsx";
import { LogsPage } from "./logs.tsx";
import { href, useRoute } from "./router.ts";
import { applyTheme } from "./theme.ts";
import { ErrorBoundary } from "./ui.tsx";
import { WorkspacePage } from "./workspace.tsx";

applyTheme();

function Toasts() {
  const list = useToasts();
  return <div class="toasts" aria-live="polite">{list.map((t) => <div class={"toast" + (t.bad ? " toast-bad" : "")} key={t.id}>{t.msg}</div>)}</div>;
}

function Shell({ user, onLogout }: { user: string; onLogout: () => void }) {
  const route = useRoute();
  const [a, b, c, d] = route.parts;
  let page;
  if (a === "account") page = <AccountPage onLogout={onLogout} />;
  else if (a === "d" && b && c === "w" && d) page = <WorkspacePage key={b + d} devId={b} wsId={d} tab={route.parts[4] ?? "changes"} route={route} />;
  else if (a === "d" && b && c === "logs") page = <LogsPage key={b} id={b} level={route.q.get("level") ?? undefined} />;
  else if (a === "d" && b) page = <DevicePage key={b} id={b} />;
  else page = <DevicesPage />;
  const onAccount = a === "account";
  return (
    <div class="app">
      <nav class="nav" aria-label="Main">
        <div class="brand nav-brand"><Logo size={24} />Doroko</div>
        <a class="nav-link" href={href([])} aria-current={!onAccount ? "page" : undefined}><Icon name="monitor" size={20} /><span>Devices</span></a>
        <a class="nav-link" href={href(["account"])} aria-current={onAccount ? "page" : undefined}><Icon name="user" size={20} /><span>Account</span></a>
        <div class="nav-foot"><Icon name="user" size={16} /><span class="truncate">{user}</span></div>
      </nav>
      <main class="main"><ErrorBoundary reset={route.parts.join("/")}>{page}</ErrorBoundary></main>
      <Toasts />
    </div>
  );
}

function App() {
  const [user, setUser] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    api("/api/me").then((r) => { if (r.ok) { setCsrf(r.data.csrf); setUser(r.data.username); } setReady(true); });
    const un = () => { setCsrf(""); setUser(null); };
    addEventListener("doroko:unauth", un);
    return () => removeEventListener("doroko:unauth", un);
  }, []);
  if (!ready) return null;
  return user ? <Shell user={user} onLogout={() => { setCsrf(""); setUser(null); location.hash = ""; }} /> : <><Login onDone={setUser} /><Toasts /></>;
}

render(<App />, document.getElementById("app")!);
