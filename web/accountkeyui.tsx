import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { AccountCred } from "../shared/account.ts";
import { api, toast } from "./api.ts";
import { STATIC } from "./build.ts";
import { enablePostQuantum, forgetHere, forgetServerCopy, localState, pushRevocations, recoveryState, revoke, serverKey, syncAccount, trustWithRecoveryCode, upgradeDevice, type ApprovalRequest, type LocalState, type RecoverySource, type RecoveryState, type ServerKey } from "./accountkey.ts";
import { ApproveBrowserSheet, RequestBrowserSheet } from "./browserpairui.tsx";
import { fingerprintOf } from "./devicekeys.ts";
import { PairDevice } from "./pairui.tsx";
import { BrowserInvite } from "./pairqr.tsx";
import { RecoveryFrom, SaveRecoveryFile, fromReady } from "./recoveryui.tsx";
import { cmpVersion } from "../shared/compareversion.ts";
import { Badge, Button, Card, Field, Notice, Section, Sheet, Spinner } from "./ui.tsx";

type Device = { id: string; name: string; online: boolean; version?: string; shared?: boolean };
const when = (t: number) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** Account → Account key: create it, trust this browser, authorize devices, revoke what is lost. See web/accountkey.ts. */
export function AccountKeySection({ onReady, requests = [] }: { onReady?: () => void; requests?: ApprovalRequest[] } = {}) {
  const [local, setLocal] = useState<LocalState | null>(null);
  const [key, setKey] = useState<ServerKey | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [fp, setFp] = useState("");
  const [busy, setBusy] = useState("");
  const [sheet, setSheet] = useState<"" | "trust" | "link" | "pq" | "forget">("");
  const [copies, setCopies] = useState<RecoveryState | null>(null);
  const [pairingDev, setPairing] = useState<Device | null>(null);
  const [reviewing, setReviewing] = useState<ApprovalRequest | null>(null);
  const [approved, setApproved] = useState<string[]>([]);
  const reload = async () => {
    const [k, l, d] = await Promise.all([serverKey(true).catch(() => null), localState(), api<Device[]>("/api/devices")]);
    const list = d.ok ? d.data : [];
    setKey(k); setLocal(l); setDevices(list); setCopies(await recoveryState());
    setFp(k?.rootPk ? await fingerprintOf(k.rootPk) : "");
    return list;
  };
  useEffect(() => { void (async () => {
    // here every device that is online is asked, not just one: each one that has the recovery copy counts
    const online = (await reload()).filter((d) => d.online && d.shared);
    if (!online.length) return;
    await Promise.allSettled(online.map((d) => syncAccount(d.id)));
    setCopies(await recoveryState());
  })().catch(() => {}); }, []);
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

  /** Post-quantum signatures just went on: the devices that are online get their new credential now, the others when they next connect. */
  const upgradeAll = async () => {
    const { pqPending } = await localState();
    const online = devices.filter((d) => d.online && pqPending.includes(d.id));
    const done = (await Promise.allSettled(online.map((d) => upgradeDevice(d.id)))).filter((r) => r.status === "fulfilled").length;
    await reload();
    if (done) toast(`${done} device${done === 1 ? "" : "s"} now sign${done === 1 ? "s" : ""} post-quantum too`);
    if (done < online.length) toast(`${online.length - done} online device${online.length - done === 1 ? "" : "s"} could not be upgraded yet. Try Finish in Account key.`, true);
  };

  return (
    <Section title="Account key" action={key?.rootPk ? <Badge tone={local.trusted ? "ok" : "warn"}>{local.trusted ? "This browser is trusted" : "Not trusted here"}</Badge> : <Badge tone="warn">Not set up</Badge>}>
      <Card class="stack">
        {!key?.rootPk ? <>
          Identity unavailable.
        </> : <>
          {local.trusted && local.hasRoot && requests.filter((req) => !approved.includes(req.id)).map((req) => (
            <Notice key={req.id} tone="accent" action={<Button sm onClick={() => setReviewing(req)}>Review request</Button>}>
              {req.label} is requesting access.
            </Notice>
          ))}
          {local.hasRoot && !STATIC && <BrowserInvite root={key.rootPk} />}
          {STATIC && local.trusted && <div class="faint small">To use another browser too, open this page there and choose <b>Use recovery code</b>.</div>}
          <div class="faint small">Fingerprint <span class="mono">{fp}</span>. On a device, <code>doroko account</code> shows the key it belongs to: the two must match.</div>
          {local.trusted && !local.pq && <Notice tone="accent" action={<Button sm onClick={() => setSheet("pq")}>Turn on</Button>}>Post-quantum signatures are off for this account.</Notice>}
          {local.trusted && local.pqPending.length > 0 && <Notice tone="warn" action={<Button sm disabled={!!busy} onClick={() => void run("pq", upgradeAll)}>Finish</Button>}>
            {local.pqPending.length} device{local.pqPending.length === 1 ? "" : "s"} still need{local.pqPending.length === 1 ? "s" : ""} a post-quantum key. Offline ones get it when they connect to this browser.
          </Notice>}
          {local.trusted && local.pq && !local.pqPending.length && <div class="faint small">Post-quantum signatures are on (ML-DSA-65 beside Ed25519).</div>}
          {local.trusted && copies && <RecoveryCopyInfo copies={copies} devices={devices.filter((d) => authorized.has(d.id))} canDelete={local.hasRoot} onSaved={() => void recoveryState().then(setCopies)} onDelete={() => setSheet("forget")} />}
          {!local.trusted && <div class="stack">
            {!STATIC && <Button primary block onClick={() => setSheet("link")}>Approve from another browser</Button>}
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
        </>}
      </Card>
      {pairingDev && <Sheet title={`Authorize ${pairingDev.name}`} onClose={() => setPairing(null)}><PairDevice deviceId={pairingDev.id} name={pairingDev.name} onDone={() => { setPairing(null); void reload(); }} /></Sheet>}
      {sheet === "trust" && <TrustSheet ask={!key?.wrapped} onClose={() => setSheet("")} onDone={() => { setSheet(""); void reload(); toast("This browser is trusted"); onReady?.(); }} />}
      {sheet === "pq" && <TrustSheet title="Post-quantum signatures" action="Turn on" submit={enablePostQuantum} onClose={() => setSheet("")}
        note={<>Adds a second signature that a quantum computer can’t forge. The new key is backed up under your recovery code. <b>Your other browsers will need approving again</b>, and your devices are upgraded from this browser, so keep it until they are done.</>}
        onDone={() => { setSheet(""); toast("Post-quantum signatures are on"); void upgradeAll(); }} />}
      {sheet === "forget" && <TrustSheet title="Delete the server’s copy" action="Check and delete" submit={forgetServerCopy} onClose={() => setSheet("")}
        note={<>Your recovery code first checks that the copy your devices keep really opens. Then this server deletes everything it still stores about your account. <b>This cannot be undone.</b></>}
        onDone={() => { setSheet(""); void reload(); toast("Deleted from the server"); }} />}
      {sheet === "link" && <RequestBrowserSheet onClose={() => setSheet("")} onDone={() => { setSheet(""); void reload(); toast("This browser is trusted"); onReady?.(); }} />}
      {reviewing && <ApproveBrowserSheet request={reviewing} onClose={() => setReviewing(null)} onDone={() => {
        setApproved((ids) => [...ids, reviewing.id]); setReviewing(null); toast("Browser approved"); void reload();
      }} />}
    </Section>
  );
}

/** Where the account's recovery copy is, and what to do while that is too few places. */
function RecoveryCopyInfo({ copies, devices, canDelete, onSaved, onDelete }: { copies: RecoveryState; devices: Device[]; canDelete: boolean; onSaved: () => void; onDelete: () => void }) {
  if (!copies.here && !copies.onServer) return <Notice tone="warn">This browser has no recovery copy of your account yet. It gets one when one of your devices is online.</Notice>;
  const having = devices.filter((d) => copies.devices.includes(d.id)).length, old = devices.filter((d) => !d.version || cmpVersion(d.version, "0.5.15") < 0);
  const wait = !having ? "One of your devices has to have the copy first." : old.length ? `Update ${old.map((d) => d.name).join(", ")} first: until then ${old.length === 1 ? "it needs" : "they need"} this server's record to connect.` : "";
  return <>
    {copies.here && (having < 2 && !copies.file
      ? <Notice tone="warn" action={<SaveRecoveryFile onSaved={onSaved} />}>{having ? "Only one of your devices has" : "None of your devices has"} your recovery copy. If you lose {having ? "it" : "this browser"} and your trusted browsers, your account is gone. Save the recovery file and keep it apart from your recovery code.</Notice>
      : <div class="cluster"><span class="faint small">Recovery copy: on {having} of {devices.length} device{devices.length === 1 ? "" : "s"}{copies.file ? ", and saved as a file" : ""}. It opens only with your recovery code.</span><SaveRecoveryFile onSaved={onSaved} /></div>)}
    {copies.onServer && <Notice action={canDelete && copies.here ? <Button sm danger disabled={!!wait} onClick={onDelete}>Delete it</Button> : undefined}>
      This server still has the recovery copy it used to store. {copies.here ? wait || "Your devices have it now, so the server's can go." : "Enter your recovery code here, and your devices take it over."}
    </Notice>}
  </>;
}

function TrustSheet({ onClose, onDone, ask, title = "Trust this browser", action = title, submit = trustWithRecoveryCode, note = "The recovery code decrypts your account key in this browser only; it is never sent anywhere." }: {
  onClose: () => void; onDone: () => void; title?: string; action?: string; submit?: (code: string, signedOut?: boolean, from?: RecoverySource) => Promise<void>; note?: ComponentChildren; /** This browser has no recovery copy: it has to come from somewhere. */ ask?: boolean;
}) {
  const [code, setCode] = useState(""), [busy, setBusy] = useState(false), [from, setFrom] = useState<RecoverySource>();
  const go = async () => {
    setBusy(true);
    try { await submit(code, false, from); onDone(); } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return (
    <Sheet title={title} onClose={onClose}>
      <div class="stack">
        <p class="small faint">{note}</p>
        {ask && <RecoveryFrom onChange={setFrom} />}
        <Field label="Recovery code" id="ak-code"><input id="ak-code" class="mono" autocomplete="off" spellcheck={false} value={code} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" onInput={(e) => setCode(e.currentTarget.value)} /></Field>
        <Button primary block disabled={busy || !fromReady(from) || code.replace(/[^A-Za-z0-9]/g, "").length < 32} onClick={() => void go()}>{busy ? "Checking…" : action}</Button>
      </div>
    </Sheet>
  );
}
