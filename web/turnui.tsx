import { useEffect, useState } from "preact/hooks";
import { api, toast } from "./api.ts";
import { forgetIce } from "./rtcrpc.ts";
import { Button, Card, Field, Section, Segmented, Sheet } from "./ui.tsx";

type Entry = { id: string; kind: "static" | "secret"; urls: string[]; username?: string; createdAt: number };

/**
 * Account → Relay, for when a browser and a device (or two devices) cannot reach each other directly: the Doroko server itself, once you
 * turn that on, or your own TURN servers. Either only forwards encrypted packets it cannot read. Without one, such pairs cannot connect.
 */
export function TurnRelays() {
  const [list, setList] = useState<Entry[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [own, setOwn] = useState<{ on: boolean; allowed: boolean } | null>(null), [busy, setBusy] = useState(false);
  useEffect(() => { void api<{ on: boolean; allowed: boolean }>("/api/account/relay").then((r) => { if (r.ok) setOwn(r.data); }, () => {}); }, []);
  const turnOwn = async (on: boolean) => {
    setBusy(true);
    const r = await api<{ error?: string }>("/api/account/relay", "POST", { on }).catch((e: Error) => ({ ok: false, data: { error: e.message } }));
    setBusy(false);
    if (!r.ok) { toast(r.data?.error ?? "Could not change it", true); return; }
    setOwn((o) => o && { ...o, on }); forgetIce();
    toast(on ? "Server relay on" : "Server relay off");
  };
  const reload = async () => { const r = await api<Entry[]>("/api/account/turn"); setList(r.ok ? r.data : []); };
  useEffect(() => { void reload(); }, []);
  const remove = async (e: Entry) => {
    if (!confirm(`Remove the relay ${e.urls[0]}? Connections that needed it will fail until another is set up.`)) return;
    const r = await api<{ error?: string }>("/api/account/turn/delete", "POST", { id: e.id });
    if (!r.ok) toast(r.data?.error ?? "Could not remove it", true); else { toast("Relay removed"); forgetIce(); void reload(); }
  };
  return (
    <Section title="Relay" action={<Button sm icon="plus" onClick={() => setAdding(true)}>Add TURN</Button>}>
      <Card class="stack">
        <p class="faint small">For when your browser and a device, or two devices, cannot reach each other directly (strict firewalls, carrier NAT). A relay only forwards packets that are encrypted end to end.</p>
        <div class="row">
          <div><div class="card-title">Doroko server</div>
            <div class="faint small">{own && !own.allowed ? "Turned off by whoever runs this server" : "Last resort when nothing else connects. Not for video or remote desktop. The server sees which devices talk, when and how much, never what."}</div></div>
          <Segmented label="Relay through the Doroko server" value={own?.on ? "on" : "off"} disabled={!own?.allowed || busy} onChange={(v) => void turnOwn(v === "on")} options={[["on", "On"], ["off", "Off"]]} />
        </div>
        <p class="faint small">Or your own TURN servers, such as coturn on a small machine. Passwords and secrets are stored encrypted and never shown again.</p>
        {list && !list.length && <p class="faint small">{own?.on ? "No TURN relay set up." : "No relay set up: only direct connections are possible."}</p>}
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
    toast("Relay added"); forgetIce(); onDone();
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
