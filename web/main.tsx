import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { AccountPage } from "./account.tsx";
import { api, setCsrf, useToasts } from "./api.ts";
import { DevicePage, DevicesPage } from "./devices.tsx";
import { Login } from "./login.tsx";
import { href, useRoute } from "./router.ts";
import { WorkspacePage } from "./workspace.tsx";

function Toasts() {
  const list = useToasts();
  return <div class="toasts" aria-live="polite">{list.map((t) => <div class={"toast" + (t.bad ? " bad" : "")} key={t.id}>{t.msg}</div>)}</div>;
}

function Shell({ user, onLogout }: { user: string; onLogout: () => void }) {
  const route = useRoute();
  const [a, b, c, d] = route.parts;
  let page;
  if (a === "account") page = <AccountPage onLogout={onLogout} />;
  else if (a === "d" && b && c === "w" && d) page = <WorkspacePage key={b + d} devId={b} wsId={d} tab={route.parts[4] ?? "changes"} route={route} />;
  else if (a === "d" && b) page = <DevicePage key={b} id={b} />;
  else page = <DevicesPage />;
  const onAccount = a === "account";
  return (
    <div class="app">
      <nav class="nav" aria-label="Main">
        <div class="brand navbrand">Doroko</div>
        <a class={"navlink" + (!onAccount ? " on" : "")} href={href([])}><span class="ni">▣</span><span>Devices</span></a>
        <a class={"navlink" + (onAccount ? " on" : "")} href={href(["account"])}><span class="ni">☺</span><span>Account</span></a>
        <div class="navfoot mute small">{user}</div>
      </nav>
      <main class="main">{page}</main>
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
