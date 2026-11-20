import { useState } from "preact/hooks";
import { api, toast, useLoad } from "./api.ts";
import { Badge, Button, Card, ErrorBox, Field, Section, Spinner } from "./ui.tsx";

type AdminUser = { id: number; username: string; isAdmin: boolean; setupRequired: boolean; createdAt: number; current: boolean };
type SetupLink = { username: string; setupUrl: string; expiresAt: number; action: "created" | "reset" };

export function AdminUsers() {
  const { data, error, loading, reload } = useLoad(async () => {
    const result = await api<AdminUser[] | { error?: string }>("/api/admin/users");
    if (!result.ok) throw new Error((result.data as { error?: string })?.error ?? "Could not load users");
    return result.data as AdminUser[];
  }, []);
  const [link, setLink] = useState<SetupLink | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async (event: Event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const username = String(new FormData(form).get("username") ?? "").trim();
    setBusy(true);
    try {
      const result = await api<Omit<SetupLink, "action"> & { error?: string }>("/api/admin/users", "POST", { username });
      if (!result.ok) { toast(result.data?.error ?? "Could not create user", true); return; }
      setLink({ ...result.data, action: "created" });
      form.reset();
      toast(`User ${result.data.username} created`);
      reload();
    } catch { toast("Could not reach the server", true); }
    finally { setBusy(false); }
  };

  const resetPassword = async (user: AdminUser) => {
    setBusy(true);
    try {
      const result = await api<Omit<SetupLink, "action"> & { error?: string }>(`/api/admin/users/${user.id}/password-reset`, "POST");
      if (!result.ok) { toast(result.data?.error ?? "Could not create password setup link", true); return; }
      setLink({ ...result.data, action: "reset" });
      toast(`Password reset link created for ${user.username}`);
    } catch { toast("Could not reach the server", true); }
    finally { setBusy(false); }
  };

  const remove = async (user: AdminUser) => {
    if (user.current || !confirm(`Remove ${user.username}? Their sessions and enrolled devices will be revoked from Doroko. Files on those devices will not be deleted.`)) return;
    setBusy(true);
    try {
      const result = await api<{ error?: string }>(`/api/admin/users/${user.id}`, "DELETE");
      if (!result.ok) { toast(result.data?.error ?? "Could not remove user", true); return; }
      if (link?.username === user.username) setLink(null);
      toast(`User ${user.username} removed`);
      reload();
    } catch { toast("Could not reach the server", true); }
    finally { setBusy(false); }
  };

  const copy = async () => {
    if (!link) return;
    try { await navigator.clipboard.writeText(link.setupUrl); toast("Setup link copied"); }
    catch { toast("Select and copy the setup link manually", true); }
  };

  return (
    <Section title="User administration">
      <Card class="stack">
        <div><div class="card-title">Add a user</div><div class="faint small">They will set their own password from a one-time link.</div></div>
        <form class="cluster" onSubmit={create}>
          <Field label="Username" id="admin-new-user" hint="1-64 characters: letters, numbers, dot, underscore or hyphen.">
            <input id="admin-new-user" name="username" autoComplete="off" minLength={1} maxLength={64} pattern="[A-Za-z0-9._-]+" required />
          </Field>
          <Button primary type="submit" disabled={busy}>Create user</Button>
        </form>
        {link && <div class="stack">
          <div class="notice notice-ok"><div>{link.action === "created" ? `Send this one-time setup link to ${link.username}.` : `Send this one-time password reset link to ${link.username}. Existing sessions were signed out.`} It expires {new Date(link.expiresAt).toLocaleString()}.</div></div>
          <Field label="One-time link"><input class="mono" value={link.setupUrl} readOnly onFocus={(event) => (event.currentTarget as HTMLInputElement).select()} /></Field>
          <Button sm onClick={copy}>Copy link</Button>
        </div>}
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data ? <Spinner /> : <div class="list">
          {(data ?? []).map((user) => <div class="item" key={user.id}>
            <div class="item-main">
              <div class="item-title cluster">{user.username}{user.isAdmin && <Badge tone="accent">Administrator</Badge>}{user.setupRequired && <Badge tone="warn">Setup required</Badge>}{user.current && <Badge tone="ok">You</Badge>}</div>
              <div class="item-sub">Added {new Date(user.createdAt).toLocaleDateString()}</div>
            </div>
            <div class="cluster">
              <Button sm disabled={busy} onClick={() => void resetPassword(user)}>Reset password</Button>
              <Button sm danger disabled={busy || user.current} onClick={() => void remove(user)}>Remove</Button>
            </div>
          </div>)}
        </div>}
      </Card>
    </Section>
  );
}
