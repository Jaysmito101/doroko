import { useState } from "preact/hooks";
import { ago, api, toast, useLoad } from "./api.ts";
import { ErrorBox, Header, Spinner } from "./ui.tsx";

type Account = { username: string; totp: boolean; sessions: { id: string; createdAt: number; lastSeen: number; ip: string; ua: string; current: boolean }[] };

const shortUa = (ua: string) => {
  const b = /(Edg|Chrome|Firefox|Safari)\//.exec(ua)?.[1] ?? "Browser";
  const os = /(Windows|Android|iPhone|iPad|Mac OS X|Linux)/.exec(ua)?.[1] ?? "";
  return `${b === "Edg" ? "Edge" : b}${os ? " on " + os.replace("Mac OS X", "macOS") : ""}`;
};

function Password() {
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement, f = new FormData(form);
    if (f.get("next") !== f.get("again")) return toast("New passwords do not match", true);
    setBusy(true);
    const r = await api("/api/account/password", "POST", { current: f.get("current"), next: f.get("next") });
    setBusy(false);
    if (r.ok) { toast("Password changed. Other sessions signed out."); form.reset(); } else toast(r.data?.error ?? "Failed", true);
  };
  return (
    <form class="card" onSubmit={submit}>
      <div><strong>Change password</strong></div>
      <label for="cp">Current password</label>
      <input id="cp" name="current" type="password" autocomplete="current-password" required />
      <label for="np">New password (12+ characters)</label>
      <input id="np" name="next" type="password" autocomplete="new-password" minLength={12} maxLength={256} required />
      <label for="np2">Repeat new password</label>
      <input id="np2" name="again" type="password" autocomplete="new-password" minLength={12} required />
      <button class="primary block" disabled={busy}>Update password</button>
    </form>
  );
}

function Totp({ enabled, onChange }: { enabled: boolean; onChange: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [pw, setPw] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const start = async () => {
    const r = await api("/api/account/totp/setup", "POST");
    if (r.ok) setSetup(r.data); else toast(r.data?.error ?? "Failed", true);
  };
  const enable = async () => {
    const r = await api("/api/account/totp/enable", "POST", { code: code.replace(/\s/g, "") });
    if (r.ok) { toast("Two-factor enabled"); setSetup(null); setCode(""); setCodes(r.data.recoveryCodes); onChange(); } else toast(r.data?.error ?? "Failed", true);
  };
  const disable = async () => {
    const r = await api("/api/account/totp/disable", "POST", { password: pw, code: code.replace(/\s/g, "") });
    if (r.ok) { toast("Two-factor disabled"); setCode(""); setPw(""); onChange(); } else toast(r.data?.error ?? "Failed", true);
  };
  return (
    <div class="card">
      <div class="row"><strong>Two-factor authentication</strong><span class={"badge " + (enabled ? "added" : "deleted")}>{enabled ? "on" : "off"}</span></div>
      {!enabled && !setup && <><p class="mute">Protect sign-in with an authenticator app (TOTP).</p><button class="primary" onClick={start}>Set up</button></>}
      {!enabled && setup && <>
        <p>Add this account in your authenticator app, then enter the 6-digit code.</p>
        <a class="btnlink block" href={setup.uri}>Open in authenticator app</a>
        <label>Or enter this key manually</label>
        <pre class="cmd">{setup.secret}</pre>
        <label for="tc">Code</label>
        <input id="tc" inputMode="numeric" autocomplete="one-time-code" maxLength={7} value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} />
        <button class="primary block" disabled={code.replace(/\s/g, "").length !== 6} onClick={enable}>Verify and enable</button>
      </>}
      {codes && <>
        <p><strong>Save these recovery codes now.</strong> Each works once if you lose your authenticator. They won't be shown again.</p>
        <pre class="cmd">{codes.join("\n")}</pre>
        <button class="primary block" onClick={() => setCodes(null)}>I saved them</button>
      </>}
      {enabled && !codes && <>
        <label for="dp">Password</label>
        <input id="dp" type="password" value={pw} autocomplete="current-password" onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
        <label for="dc">Current code</label>
        <input id="dc" inputMode="numeric" maxLength={7} value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} />
        <button class="danger block" disabled={!pw || code.replace(/\s/g, "").length !== 6} onClick={disable}>Disable two-factor</button>
      </>}
    </div>
  );
}

export function AccountPage({ onLogout }: { onLogout: () => void }) {
  const { data, error, loading, reload } = useLoad(async () => {
    const r = await api<Account>("/api/account");
    if (!r.ok) throw new Error("failed to load account");
    return r.data;
  }, []);
  const revoke = async (id: string) => { await api("/api/account/sessions/revoke", "POST", { id }); toast("Session signed out"); reload(); };
  const logout = async () => { await api("/api/logout", "POST"); onLogout(); };
  return (
    <>
      <Header title="Account" sub={data?.username} />
      <div class="content">
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data && <Spinner />}
        {data && <>
          <Password />
          <Totp enabled={data.totp} onChange={reload} />
          <div class="card">
            <div class="row"><strong>Active sessions</strong>
              {data.sessions.length > 1 && <button class="sm danger" onClick={() => revoke("others")}>Sign out others</button>}</div>
            {data.sessions.map((s) => (
              <div class="row sess" key={s.id}>
                <div>
                  <div>{shortUa(s.ua)} {s.current && <span class="badge added">this device</span>}</div>
                  <div class="mute small">{s.ip || "unknown ip"} · active {ago(s.lastSeen)}</div>
                </div>
                {!s.current && <button class="sm danger" onClick={() => revoke(s.id)}>Sign out</button>}
              </div>
            ))}
          </div>
          <p class="mute small">New users are created on the server with <span class="mono">bun run cli user add</span>.</p>
          <button class="block" onClick={logout}>Sign out</button>
        </>}
      </div>
    </>
  );
}
