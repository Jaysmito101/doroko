import { api, setCsrf } from "./api.ts";
import { Logo } from "./icons.tsx";
import { Button, Card, Field } from "./ui.tsx";

export function PasswordSetupPage({ token, onDone }: { token: string; onDone: (username: string) => void }) {
  const submit = async (event: Event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const values = new FormData(form);
    const password = String(values.get("password") ?? "");
    const again = String(values.get("again") ?? "");
    const error = form.querySelector<HTMLElement>(".form-error")!;
    if (!token) { error.textContent = "This setup link is missing its token. Ask an administrator for a new link."; return; }
    if (password !== again) { error.textContent = "Passwords do not match."; return; }
    const button = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
    button.disabled = true; button.textContent = "Setting password…"; error.textContent = "";
    try {
      const result = await api<{ username: string; csrf: string; error?: string }>("/api/password/setup", "POST", { token, password });
      if (result.ok) {
        setCsrf(result.data.csrf);
        location.hash = "";
        onDone(result.data.username);
        return;
      }
      error.textContent = result.data?.error ?? "Could not finish account setup.";
    } catch {
      error.textContent = "Could not reach the server. Try again.";
    }
    button.disabled = false; button.textContent = "Set password and continue";
  };

  return (
    <main class="login">
      <div class="login-brand"><Logo size={44} /><h1>Doroko</h1></div>
      <Card class="login-card">
        <form class="stack" onSubmit={submit}>
          <div><h2 class="card-title">Finish setting up your account</h2><p class="faint small">Choose a password to activate your Doroko account. Passwords must be at least 12 characters.</p></div>
          {!token && <div class="form-error" role="alert">This setup link is missing its token. Ask an administrator for a new link.</div>}
          <Field label="Password" id="setup-password"><input id="setup-password" name="password" type="password" autocomplete="new-password" minLength={12} maxLength={256} required autofocus /></Field>
          <Field label="Repeat password" id="setup-again"><input id="setup-again" name="again" type="password" autocomplete="new-password" minLength={12} maxLength={256} required /></Field>
          <div class="form-error" role="alert" />
          <Button primary block type="submit" disabled={!token}>Set password and continue</Button>
        </form>
      </Card>
      <p class="faint small center">Setup links are single-use and expire after 24 hours.</p>
      <p class="faint small center"><a href="#/">Back to Doroko</a></p>
    </main>
  );
}
