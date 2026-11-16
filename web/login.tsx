import { useState } from "preact/hooks";
import { api, setCsrf } from "./api.ts";

export function Login({ onDone }: { onDone: (u: string) => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [needTotp, setNeedTotp] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    setBusy(true); setError("");
    const body: Record<string, unknown> = { username: f.get("username"), password: f.get("password") };
    if (f.get("code")) body.code = String(f.get("code")).replace(/\s/g, "");
    const r = await api("/api/login", "POST", body);
    setBusy(false);
    if (r.ok) { setCsrf(r.data.csrf); onDone(r.data.username); }
    else if (r.data?.totp) setNeedTotp(true);
    else setError(r.status === 429 ? "Too many attempts. Try again later." : "Invalid credentials.");
  };
  return (
    <main class="login">
      <h1 class="brand">Doroko</h1>
      <form class="card" onSubmit={submit}>
        <label for="u">Username</label>
        <input id="u" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" required maxLength={64} />
        <label for="p">Password</label>
        <input id="p" name="password" type="password" autocomplete="current-password" required maxLength={256} />
        {needTotp && <>
          <label for="c">Authenticator or recovery code</label>
          <input id="c" name="code" autocomplete="one-time-code" autocapitalize="none" autocorrect="off" maxLength={16} required autofocus />
        </>}
        <div class="err" role="alert">{error}</div>
        <button class="primary block" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
      <p class="mute center">Accounts are created by the server admin.</p>
    </main>
  );
}
