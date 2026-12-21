import { useEffect, useState } from "preact/hooks";
import type { AccountCred } from "../shared/account.ts";
import { api, toast } from "./api.ts";
import { createAccountKey, forgetHere, localState, pushRevocations, resetAccountKey, revoke, serverKey, trustWithRecoveryCode, type ApprovalRequest, type LocalState, type ServerKey } from "./accountkey.ts";
import { ApproveBrowserSheet, RequestBrowserSheet } from "./browserpairui.tsx";
import { fingerprintOf } from "./devicekeys.ts";
import { PairDevice } from "./pairui.tsx";
import { Badge, Button, Card, Field, Notice, Section, Sheet, Spinner } from "./ui.tsx";

type Device = { id: string; name: string; online: boolean };
const when = (t: number) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** Account → Account key: create it, trust this browser, authorize devices, revoke what is lost. See web/accountkey.ts. */
export function AccountKeySection({ onReady, requests = [] }: { onReady?: () => void; requests?: ApprovalRequest[] } = {}) {
  const [local, setLocal] = useState<LocalState | null>(null);
  const [key, setKey] = useState<ServerKey | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [fp, setFp] = useState("");
  const [busy, setBusy] = useState("");
  const [sheet, setSheet] = useState<"" | "create" | "trust" | "link" | "reset">("");
  const [code, setCode] = useState("");
  const [pairingDev, setPairing] = useState<Device | null>(null);
  const [reviewing, setReviewing] = useState<ApprovalRequest | null>(null);
  const [approved, setApproved] = useState<string[]>([]);
  const reload = async () => {
    const [k, l, d] = await Promise.all([serverKey(true).catch(() => null), localState(), api<Device[]>("/api/devices")]);
    setKey(k); setLocal(l); setDevices(d.ok ? d.data : []);
    setFp(k?.rootPk ? await fingerprintOf(k.rootPk) : "");
  };
  useEffect(() => { void reload(); }, []);
  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try { await fn(); await reload(); } catch (e) { toast((e as Error).message, true); }
    setBusy("");
  };
  if (!local || (!key && local.supported)) return <Section title="Account key"><Card><Spinner /></Card></Section>;
  if (!local.supported) return <Section title="Account key"><Notice tone="warn">This browser cannot hold an account key (it lacks Ed25519 in Web Crypto). Use a current Chrome, Edge, Firefox or Safari.</Notice></Section>;

  const revoked = new Set(key?.revoked?.revoked ?? []);
  const creds = (key?.creds ?? []).filter((c) => !revoked.has(c.pk));
  const browsers = creds.filter((c) => c.kind === "client"), authorized = new Map(creds.filter((c) => c.kind === "device").map((c) => [c.dev!, c]));
  const doRevoke = (c: AccountCred) => {
    const what = c.kind === "client" ? `the browser "${c.label}"` : `the device "${c.label}"`;
    if (!confirm(`Revoke ${what}? It can no longer ${c.kind === "client" ? "reach your devices" : "be reached"} with this account key.`)) return;
    void run("revoke", async () => {
      const r = await revoke([c.pk]);
      const online = devices.filter((d) => d.online && authorized.has(d.id) && d.id !== c.dev).map((d) => d.id);
      const n = await pushRevocations(r, online);
      if (c.pk === local.clientPk) await forgetHere();
      toast(`Revoked; ${n} online device${n === 1 ? "" : "s"} told now, the rest at their next session`);
    });
  };

  return (
    <Section title="Account key" action={key?.rootPk ? <Badge tone={local.trusted ? "ok" : "warn"}>{local.trusted ? "This browser is trusted" : "Not trusted here"}</Badge> : <Badge tone="warn">Not set up</Badge>}>
      <Card class="stack">
        {!key?.rootPk ? <>
          <div class="faint small">An account key makes your devices accept only browsers you trusted, and your browsers accept only devices you authorized: another account, or the server, cannot connect to them. Its private half stays in your trusted browsers; you get a recovery code to trust new ones.</div>
          <div class="row-end"><Button primary sm icon="shield" disabled={!!busy} onClick={() => setSheet("create")}>Create account key</Button></div>
        </> : <>
          <div class="faint small">Fingerprint <span class="mono">{fp}</span>. On a device, <code>doroko account</code> shows the key it belongs to: the two must match.</div>
          {!local.trusted && <div class="stack">
            <Button primary block onClick={() => setSheet("link")}>Approve from another browser</Button>
            <Button block onClick={() => setSheet("trust")}>Use recovery code</Button>
          </div>}
          {local.trusted && <><div class="card-title">Devices</div>
          <div class="list">{devices.map((d) => {
            const c = authorized.get(d.id);
            return (
              <div class="item" key={d.id}>
                <span class="item-main"><span class="item-title">{d.name} {c ? <Badge tone="ok">Authorized</Badge> : <Badge tone="warn">Not authorized</Badge>}</span>
                  <span class="item-sub">{c ? `since ${when(c.iat)}` : d.online ? "Refused by your trusted browsers until authorized" : "Offline: authorize it when it is online"}</span></span>
                {!c && local.hasRoot && <Button sm disabled={!d.online || !!busy} onClick={() => setPairing(d)}>Authorize</Button>}
                {c && local.hasRoot && <Button sm ghost danger disabled={!!busy} onClick={() => doRevoke(c)}>Revoke</Button>}
              </div>
            );
          })}</div>

          <div class="card-title">Trusted browsers</div>
          {local.hasRoot && requests.filter((req) => !approved.includes(req.id)).map((req) => (
            <Notice key={req.id} tone="accent" action={<Button sm onClick={() => setReviewing(req)}>Review request</Button>}>
              {req.label} is requesting access.
            </Notice>
          ))}
          <div class="list">{browsers.map((c) => (
            <div class="item" key={c.pk}>
              <span class="item-main"><span class="item-title">{c.label} {c.pk === local.clientPk && <Badge tone="ok">This browser</Badge>}</span><span class="item-sub">trusted {when(c.iat)}</span></span>
              {local.hasRoot && <Button sm ghost danger disabled={!!busy} onClick={() => doRevoke(c)}>Revoke</Button>}
            </div>
          ))}</div>
          {!local.hasRoot && <p class="faint xs">Use the recovery code here to authorize devices or approve and revoke browsers.</p>}
          <div class="row-end">
            <Button sm onClick={() => setSheet("trust")}>Enter recovery code</Button>
          </div>
          </>}
          <div class="row-end"><Button sm ghost danger onClick={() => setSheet("reset")}>Reset account key</Button></div>
        </>}
      </Card>
      {pairingDev && <Sheet title={`Authorize ${pairingDev.name}`} onClose={() => setPairing(null)}><PairDevice deviceId={pairingDev.id} name={pairingDev.name} onDone={() => { setPairing(null); void reload(); }} /></Sheet>}
      {sheet === "create" && <CreateSheet onClose={() => setSheet("")} onCode={(c) => { setCode(c); void reload(); }} />}
      {code && <Sheet title="Your recovery code" onClose={() => { if (confirm("Did you store the recovery code somewhere safe? It is not shown again.")) setCode(""); }}>
        <div class="stack">
          <p class="small">Save this code in your password manager. It restores full account access if you lose the browsers that hold your account key.</p>
          <div class="mono recovery-code">{code}</div>
          <Button block onClick={() => { void navigator.clipboard.writeText(code).then(() => toast("Copied")); }}>Copy</Button>
          <Button block primary onClick={() => { setCode(""); onReady?.(); }}>I stored it</Button>
        </div>
      </Sheet>}
      {sheet === "trust" && <TrustSheet onClose={() => setSheet("")} onDone={() => { setSheet(""); void reload(); toast("This browser is trusted"); onReady?.(); }} />}
      {sheet === "link" && <RequestBrowserSheet onClose={() => setSheet("")} onDone={() => { setSheet(""); void reload(); toast("This browser is trusted"); onReady?.(); }} />}
      {reviewing && <ApproveBrowserSheet request={reviewing} onClose={() => setReviewing(null)} onDone={() => {
        setApproved((ids) => [...ids, reviewing.id]); setReviewing(null); toast("Browser approved"); void reload();
      }} />}
      {sheet === "reset" && <ResetSheet onClose={() => setSheet("")} onDone={() => { setSheet(""); void reload(); }} />}
    </Section>
  );
}

function CreateSheet({ onClose, onCode }: { onClose: () => void; onCode: (code: string) => void }) {
  const [pw, setPw] = useState(""), [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try { const c = await createAccountKey(pw); onClose(); onCode(c); } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return (
    <Sheet title="Create account key" onClose={onClose}>
      <div class="stack">
        <p class="small faint">After this, authorize each of your devices once (Account → Account key). Devices you have not authorized are refused by your trusted browsers.</p>
        <Field label="Your password" id="ak-pw"><input id="ak-pw" type="password" autocomplete="current-password" value={pw} onInput={(e) => setPw(e.currentTarget.value)} /></Field>
        <Button primary block disabled={busy || !pw} onClick={() => void go()}>{busy ? "Creating…" : "Create"}</Button>
      </div>
    </Sheet>
  );
}

function TrustSheet({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [code, setCode] = useState(""), [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try { await trustWithRecoveryCode(code); onDone(); } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return (
    <Sheet title="Trust this browser" onClose={onClose}>
      <div class="stack">
        <p class="small faint">The recovery code decrypts your account key in this browser only; it is never sent anywhere.</p>
        <Field label="Recovery code" id="ak-code"><input id="ak-code" class="mono" autocomplete="off" spellcheck={false} value={code} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" onInput={(e) => setCode(e.currentTarget.value)} /></Field>
        <Button primary block disabled={busy || code.replace(/[^A-Za-z0-9]/g, "").length < 32} onClick={() => void go()}>{busy ? "Checking…" : "Trust this browser"}</Button>
      </div>
    </Sheet>
  );
}

function ResetSheet({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [pw, setPw] = useState(""), [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try { await resetAccountKey(pw); toast("Account key reset"); onDone(); } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return (
    <Sheet title="Reset account key" onClose={onClose}>
      <div class="stack">
        <Notice tone="warn">Your devices keep the old key until you run <code>doroko account reset</code> on each of them; until then they refuse every browser. Reset only if you lost your recovery code and all trusted browsers.</Notice>
        <Field label="Your password" id="ak-rpw"><input id="ak-rpw" type="password" autocomplete="current-password" value={pw} onInput={(e) => setPw(e.currentTarget.value)} /></Field>
        <Button danger block disabled={busy || !pw} onClick={() => void go()}>{busy ? "Resetting…" : "Reset"}</Button>
      </div>
    </Sheet>
  );
}
