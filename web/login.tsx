import { useState } from "preact/hooks";
import { api, setCsrf } from "./api.ts";
import { Logo } from "./icons.tsx";
import { Button, Card, Field } from "./ui.tsx";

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
      <div class="login-brand"><Logo size={44} /><h1>Doroko</h1></div>
      <Card class="login-card">
        <form class="stack" onSubmit={submit}>
          <Field label="Username" id="u">
            <input id="u" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" required maxLength={64} />
          </Field>
          <Field label="Password" id="p">
            <input id="p" name="password" type="password" autocomplete="current-password" required maxLength={256} />
          </Field>
          {needTotp && (
            <Field label="Authenticator or recovery code" id="c">
              <input id="c" name="code" autocomplete="one-time-code" autocapitalize="none" autocorrect="off" maxLength={16} required autofocus />
            </Field>
          )}
          <div class="form-error" role="alert">{error}</div>
          <Button primary block type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
        </form>
      </Card>
      <p class="faint small center">New here? Open the one-time setup link from your administrator.</p>
    </main>
  );
}
