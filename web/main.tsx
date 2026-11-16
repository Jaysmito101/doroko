import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

type Device = { id: string; name: string; os: string; arch: string; version: string; last_seen: number; online: boolean };
let csrf = "";

async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(method !== "GET" ? { "x-csrf-token": csrf } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({} as T)) };
}

function Login({ onDone }: { onDone: (u: string) => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    setBusy(true); setError("");
    const r = await api("/api/login", "POST", { username: f.get("username"), password: f.get("password") });
    setBusy(false);
    if (r.ok) { csrf = r.data.csrf; onDone(r.data.username); }
    else setError(r.status === 429 ? "Too many attempts. Try later." : "Invalid credentials.");
  };
  return (
    <main class="login">
      <h1>Doroko</h1>
      <form class="card" onSubmit={submit}>
        <label for="u">Username</label>
        <input id="u" name="username" autocomplete="username" autocapitalize="none" required maxLength={64} />
        <label for="p">Password</label>
        <input id="p" name="password" type="password" autocomplete="current-password" required maxLength={256} />
        <div class="err" role="alert">{error}</div>
        <button class="primary block" disabled={busy}>Sign in</button>
      </form>
    </main>
  );
}

function AddDevice({ onClose }: { onClose: () => void }) {
  const [cmd, setCmd] = useState("");
  const [msg, setMsg] = useState("");
  const [plat, setPlat] = useState("windows");
  const gen = async () => {
    const r = await api("/api/enroll", "POST", { platform: plat });
    if (r.ok) { setCmd(r.data.command); setMsg(`Run in ${plat === "windows" ? "PowerShell" : "a terminal"} on the device. Expires in ${r.data.expiresInSec / 60} min, single use.`); }
    else setMsg("Could not create token.");
  };
  return (
    <div class="card">
      <div class="row"><strong>Add device</strong><button onClick={onClose}>Close</button></div>
      {cmd ? <pre>{cmd}</pre> : <p class="mute">Generates a one-time install command.</p>}
      <div class="mute">{msg}</div>
      {!cmd && (
        <div>
          <label for="plat">Platform</label>
          <select id="plat" value={plat} onChange={(e) => setPlat((e.target as HTMLSelectElement).value)}>
            <option value="windows">Windows</option>
            <option value="linux">Linux</option>
            <option value="macos">macOS</option>
          </select>
          <button class="primary" onClick={gen}>Generate command</button>
        </div>
      )}
    </div>
  );
}

type LogRow = { seq: number; ts: number; level: string; msg: string };
function Logs({ id }: { id: string }) {
  const [rows, setRows] = useState<LogRow[] | null>(null);
  useEffect(() => {
    const load = async () => { const r = await api<LogRow[]>(`/api/devices/${id}/logs`); if (r.ok) setRows(r.data); };
    load(); const t = setInterval(load, 5000); return () => clearInterval(t);
  }, [id]);
  if (!rows) return <p class="mute">Loading…</p>;
  if (!rows.length) return <p class="mute">No logs yet.</p>;
  return <pre class="logs">{rows.map((r) => `${new Date(r.ts).toLocaleTimeString()} ${r.level.toUpperCase().padEnd(5)} ${r.msg}`).join("\n")}</pre>;
}

function Dashboard({ user, onLogout }: { user: string; onLogout: () => void }) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const load = async () => {
    const r = await api<Device[]>("/api/devices");
    if (r.status === 401) return onLogout();
    if (r.ok) setDevices(r.data);
  };
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, []);
  const revoke = async (d: Device) => {
    if (confirm(`Revoke "${d.name}"? It will be disconnected and must re-enroll.`)) { await api(`/api/devices/${d.id}`, "DELETE"); load(); }
  };
  const logout = async () => { await api("/api/logout", "POST"); onLogout(); };
  return (
    <main>
      <header>
        <h1>Devices</h1>
        <div><span class="mute">{user} </span><button onClick={logout}>Sign out</button></div>
      </header>
      {adding ? <AddDevice onClose={() => setAdding(false)} /> : <button class="primary" onClick={() => setAdding(true)}>Add device</button>}
      <p />
      {devices?.length === 0 && <p class="mute">No devices yet.</p>}
      {devices?.map((d) => (
        <div class="card" key={d.id}>
          <div class="row">
            <div>
              <div class="name"><span class={"dot" + (d.online ? " on" : "")} />{d.name}</div>
              <div class="mute">{d.os}/{d.arch} · v{d.version || "?"} · {d.online ? "online" : d.last_seen ? "last seen " + new Date(d.last_seen).toLocaleString() : "never connected"}</div>
            </div>
            <div>
              <button onClick={() => setOpen(open === d.id ? null : d.id)}>Logs</button>{" "}
              <button class="danger" onClick={() => revoke(d)}>Revoke</button>
            </div>
          </div>
          {open === d.id && <Logs id={d.id} />}
        </div>
      ))}
    </main>
  );
}

function App() {
  const [user, setUser] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    api("/api/me").then((r) => { if (r.ok) { csrf = r.data.csrf; setUser(r.data.username); } setReady(true); });
  }, []);
  if (!ready) return null;
  return user ? <Dashboard user={user} onLogout={() => { csrf = ""; setUser(null); }} /> : <Login onDone={setUser} />;
}

render(<App />, document.getElementById("app")!);
