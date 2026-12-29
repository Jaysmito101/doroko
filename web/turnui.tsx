import { useEffect, useState } from "preact/hooks";
import { api, toast } from "./api.ts";
import { CLOUDFLARE_URLS, relayProblem, type TurnKind, type TurnRelay, type TurnView } from "../shared/turn.ts";
import { STATIC } from "./build.ts";
import { forgetIce } from "./rtcrpc.ts";
import { addRelay, removeRelay, turnSettings } from "./turn.ts";
import { Button, Card, Field, Section, Segmented, Sheet } from "./ui.tsx";


/**
 * Account → Relay, for when a browser and a device (or two devices) cannot reach each other directly: the Doroko server itself, once you
 * turn that on, or your own TURN servers. Either only forwards encrypted packets it cannot read. Without one, such pairs cannot connect.
 */
export function TurnRelays() {
  const [list, setList] = useState<TurnView[] | null>(null), [problem, setProblem] = useState("");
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
  const reload = () => turnSettings().then((r) => { setList(r.relays); setProblem(""); }, (e: Error) => setProblem(e.message));
  useEffect(() => { void reload(); }, []);
  const remove = async (e: TurnView) => {
    if (!confirm(`Remove the relay ${e.kind === "cloudflare" ? "Cloudflare" : e.urls[0]}? Connections that needed it will fail until another is set up.`)) return;
    try { setList((await removeRelay(e.id)).relays); toast("Relay removed"); } catch (x) { toast((x as Error).message, true); }
  };
  return (
    <Section title="Relay" action={<Button sm icon="plus" onClick={() => setAdding(true)}>Add TURN</Button>}>
      <Card class="stack">
        <p class="faint small">For when your browser and a device, or two devices, cannot reach each other directly (strict firewalls, carrier NAT). A relay only forwards packets that are encrypted end to end.</p>
        {!STATIC && <div class="row">
          <div><div class="card-title">Doroko server</div>
            <div class="faint small">{own && !own.allowed ? "Turned off by whoever runs this server" : "Last resort when nothing else connects. Not for video or remote desktop. The server sees which devices talk, when and how much, never what."}</div></div>
          <Segmented label="Relay through the Doroko server" value={own?.on ? "on" : "off"} disabled={!own?.allowed || busy} onChange={(v) => void turnOwn(v === "on")} options={[["on", "On"], ["off", "Off"]]} />
        </div>}
        <p class="faint small">{STATIC ? "Use your own TURN servers" : "Or your own TURN servers"}, such as coturn on a small machine, or Cloudflare's. Your devices keep them and share them with each other{STATIC ? "" : "; the Doroko server never gets them"}.</p>
        {problem && <p class="faint small">{problem}</p>}
        {list && !list.length && <p class="faint small">{own?.on ? "No TURN relay set up." : "No relay set up: only direct connections are possible."}</p>}
        {list && list.length > 0 && <div class="list">{list.map((e) => (
          <div class="item" key={e.id}>
            <span class="item-main">{e.kind === "cloudflare" ? <span class="item-title truncate">Cloudflare</span> : <span class="item-title mono truncate">{e.urls.join(", ")}</span>}
              <span class="item-sub">{e.kind === "secret" ? "shared secret: short-lived credentials" : e.kind === "cloudflare" ? `TURN key ${e.username!.slice(0, 8)}…: short-lived credentials` : `user ${e.username}`}</span></span>
            <Button sm ghost danger onClick={() => void remove(e)}>Remove</Button>
          </div>
        ))}</div>}
      </Card>
      {adding && <AddRelay onClose={() => setAdding(false)} onDone={(relays) => { setAdding(false); setList(relays); }} />}
    </Section>
  );
}

function AddRelay({ onClose, onDone }: { onClose: () => void; onDone: (relays: TurnView[]) => void }) {
  const [kind, setKind] = useState<TurnKind>("static");
  const [urls, setUrls] = useState(""), [username, setUsername] = useState(""), [credential, setCredential] = useState(""), [secret, setSecret] = useState("");
  const [keyId, setKeyId] = useState(""), [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const list = urls.split(/[\s,]+/).map((u) => u.trim()).filter(Boolean);
    const relay: TurnRelay = kind === "cloudflare" ? { kind, urls: CLOUDFLARE_URLS, username: keyId.trim(), key: token.trim(), at: Date.now() } : kind === "secret" ? { kind, urls: list, key: secret, at: Date.now() } : { kind, urls: list, username, key: credential, at: Date.now() };
    const wrong = relayProblem(relay);
    if (wrong) return toast(wrong, true);
    setBusy(true);
    try { const r = await addRelay(relay); toast("Relay added"); onDone(r.relays); } catch (e) { toast((e as Error).message, true); }
    setBusy(false);
  };
  return (
    <Sheet title="Add a TURN relay" onClose={onClose}>
      <div class="stack">
        <Segmented label="Sign-in" value={kind} onChange={setKind} options={[["static", "Password"], ["secret", "Shared secret"], ["cloudflare", "Cloudflare"]]} />
        {kind !== "cloudflare" && <Field label="Server URLs" id="turn-urls" hint="One or more, e.g. turn:relay.example.com:3478?transport=udp turns:relay.example.com:5349?transport=tcp">
          <textarea id="turn-urls" class="mono" rows={2} value={urls} spellcheck={false} onInput={(e) => setUrls(e.currentTarget.value)} />
        </Field>}
        {kind === "static" ? <>
          <Field label="Username" id="turn-user"><input id="turn-user" autocomplete="off" value={username} onInput={(e) => setUsername(e.currentTarget.value)} /></Field>
          <Field label="Password" id="turn-pw"><input id="turn-pw" type="password" autocomplete="new-password" value={credential} onInput={(e) => setCredential(e.currentTarget.value)} /></Field>
        </> : kind === "cloudflare" ? <>
          <p class="faint small">In the Cloudflare dashboard, open Realtime → TURN Server and create a TURN key. It shows the ID and the API token. Cloudflare bills your account for traffic beyond its free amount.</p>
          <Field label="TURN key ID" id="turn-cf-id"><input id="turn-cf-id" class="mono" autocomplete="off" spellcheck={false} value={keyId} onInput={(e) => setKeyId(e.currentTarget.value)} /></Field>
          <Field label="API token" id="turn-cf-token" hint="The TURN key's own token, not your account's API key. Only your devices keep it. A browser gets a credential from it that lasts two days and is renewed when it connects.">
            <input id="turn-cf-token" type="password" autocomplete="off" value={token} onInput={(e) => setToken(e.currentTarget.value)} />
          </Field>
        </> : (
          <Field label="Shared secret" id="turn-secret" hint="The relay's use-auth-secret (coturn static-auth-secret). Only your devices keep it. A browser gets a credential from it that lasts a week and is renewed when it connects.">
            <input id="turn-secret" type="password" autocomplete="off" value={secret} onInput={(e) => setSecret(e.currentTarget.value)} />
          </Field>
        )}
        <Button primary block disabled={busy || (kind === "cloudflare" ? !keyId.trim() || !token.trim() : !urls.trim() || (kind === "static" ? !username || !credential : secret.length < 16))} onClick={() => void save()}>{busy ? kind === "cloudflare" ? "Checking with Cloudflare…" : "Adding…" : "Add relay"}</Button>
      </div>
    </Sheet>
  );
}
