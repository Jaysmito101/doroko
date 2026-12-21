import { useEffect, useState } from "preact/hooks";
import { api, toast } from "./api.ts";
import { Button, Card, Field, Section, Segmented, Sheet } from "./ui.tsx";

type Entry = { id: string; kind: "static" | "secret"; urls: string[]; username?: string; createdAt: number };

/**
 * Account → Relay: your own TURN servers, for when a browser and a device (or two devices) cannot reach each other directly. Doroko has no
 * relay of its own: without one, such pairs cannot connect. The relay only forwards encrypted packets it cannot read.
 */
export function TurnRelays() {
  const [list, setList] = useState<Entry[] | null>(null);
  const [adding, setAdding] = useState(false);
  const reload = async () => { const r = await api<Entry[]>("/api/account/turn"); setList(r.ok ? r.data : []); };
  useEffect(() => { void reload(); }, []);
  const remove = async (e: Entry) => {
    if (!confirm(`Remove the relay ${e.urls[0]}? Connections that needed it will fail until another is set up.`)) return;
    const r = await api<{ error?: string }>("/api/account/turn/delete", "POST", { id: e.id });
    if (!r.ok) toast(r.data?.error ?? "Could not remove it", true); else { toast("Relay removed"); void reload(); }
  };
  return (
    <Section title="Relay (TURN)" action={<Button sm icon="plus" onClick={() => setAdding(true)}>Add</Button>}>
      <Card class="stack">
        <div class="faint small">When your browser and a device, or two devices, cannot reach each other directly (strict firewalls, carrier NAT), they connect through a TURN relay you set up here, such as coturn on a small server. The relay only forwards packets that are encrypted end to end. Passwords and secrets are stored encrypted and never shown again.</div>
        {list && !list.length && <p class="faint small">No relay set up: only direct connections are possible.</p>}
        {list && list.length > 0 && <div class="list">{list.map((e) => (
          <div class="item" key={e.id}>
            <span class="item-main"><span class="item-title mono truncate">{e.urls.join(", ")}</span>
              <span class="item-sub">{e.kind === "secret" ? "shared secret: short-lived credentials" : `user ${e.username}`}</span></span>
            <Button sm ghost danger onClick={() => void remove(e)}>Remove</Button>
          </div>
        ))}</div>}
      </Card>
      {adding && <AddRelay onClose={() => setAdding(false)} onDone={() => { setAdding(false); void reload(); }} />}
    </Section>
  );
}

function AddRelay({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState<"static" | "secret">("static");
  const [urls, setUrls] = useState(""), [username, setUsername] = useState(""), [credential, setCredential] = useState(""), [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const list = urls.split(/[\s,]+/).map((u) => u.trim()).filter(Boolean);
    const r = await api<{ error?: string }>("/api/account/turn", "POST", kind === "secret" ? { kind, urls: list, secret } : { kind, urls: list, username, credential });
    setBusy(false);
    if (!r.ok) { toast(r.data?.error ?? "Could not add the relay", true); return; }
    toast("Relay added"); onDone();
  };
  return (
    <Sheet title="Add a TURN relay" onClose={onClose}>
      <div class="stack">
        <Field label="Server URLs" id="turn-urls" hint="One or more, e.g. turn:relay.example.com:3478?transport=udp turns:relay.example.com:5349?transport=tcp">
          <textarea id="turn-urls" class="mono" rows={2} value={urls} spellcheck={false} onInput={(e) => setUrls(e.currentTarget.value)} />
        </Field>
        <Segmented label="Sign-in" value={kind} onChange={setKind} options={[["static", "Username and password"], ["secret", "Shared secret"]]} />
        {kind === "static" ? <>
          <Field label="Username" id="turn-user"><input id="turn-user" autocomplete="off" value={username} onInput={(e) => setUsername(e.currentTarget.value)} /></Field>
          <Field label="Password" id="turn-pw"><input id="turn-pw" type="password" autocomplete="new-password" value={credential} onInput={(e) => setCredential(e.currentTarget.value)} /></Field>
        </> : (
          <Field label="Shared secret" id="turn-secret" hint="The relay's use-auth-secret (coturn static-auth-secret). Doroko makes a credential valid for an hour for each connection.">
            <input id="turn-secret" type="password" autocomplete="off" value={secret} onInput={(e) => setSecret(e.currentTarget.value)} />
          </Field>
        )}
        <Button primary block disabled={busy || !urls.trim() || (kind === "static" ? !username || !credential : secret.length < 16)} onClick={() => void save()}>{busy ? "Adding…" : "Add relay"}</Button>
      </div>
    </Sheet>
  );
}
