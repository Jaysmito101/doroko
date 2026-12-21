import { useState } from "preact/hooks";
import { api, toast, useLoad } from "./api.ts";
import { Badge, Button, Card, ErrorBox, Section, Spinner } from "./ui.tsx";

type AdminUser = { id: number; username: string; isAdmin: boolean; createdAt: number; current: boolean };

export function AdminUsers() {
  const { data, error, loading, reload } = useLoad(async () => {
    const result = await api<AdminUser[] | { error?: string }>("/api/admin/users");
    if (!result.ok) throw new Error((result.data as { error?: string })?.error ?? "Could not load users");
    return result.data as AdminUser[];
  }, []);
  const [busy, setBusy] = useState(false);

  const remove = async (user: AdminUser) => {
    if (user.current || !confirm(`Remove ${user.username}? Their sessions and enrolled devices will be revoked from Doroko. Files on those devices will not be deleted.`)) return;
    setBusy(true);
    try {
      const result = await api<{ error?: string }>(`/api/admin/users/${user.id}`, "DELETE");
      if (!result.ok) { toast(result.data?.error ?? "Could not remove user", true); return; }
      toast(`User ${user.username} removed`);
      reload();
    } catch { toast("Could not reach the server", true); }
    finally { setBusy(false); }
  };

  return (
    <Section title="Identity administration">
      <Card class="stack">
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data ? <Spinner /> : <div class="list">
          {(data ?? []).map((user) => <div class="item" key={user.id}>
            <div class="item-main">
              <div class="item-title cluster">{user.username}{user.isAdmin && <Badge tone="accent">Administrator</Badge>}{user.current && <Badge tone="ok">You</Badge>}</div>
              <div class="item-sub">Added {new Date(user.createdAt).toLocaleDateString()}</div>
            </div>
            <div class="cluster">
              <Button sm danger disabled={busy || user.current} onClick={() => void remove(user)}>Remove</Button>
            </div>
          </div>)}
        </div>}
      </Card>
    </Section>
  );
}
