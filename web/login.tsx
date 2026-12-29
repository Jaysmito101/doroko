import { useEffect, useState } from "preact/hooks";
import { createAccountKey, requestApproval, resumeIdentity, savedIdentity, trustWithRecoveryCode, type RecoverySource } from "./accountkey.ts";
import { recoveryFile, type RecoveryCopy } from "../shared/recovery.ts";
import { BASE, STATIC } from "./build.ts";
import { Logo } from "./icons.tsx";
import { PairScanner } from "./pairqr.tsx";
import { validPairRoot } from "./pairlink.ts";
import { RecoveryFrom, download, fromReady, lastCopyWarning } from "./recoveryui.tsx";
import { Button, Card, Field } from "./ui.tsx";
import { happened } from "./usage.ts";

export function Login({ onCreated }: { onCreated: (code: string) => Promise<void> }) {
  const [saved, setSaved] = useState<string>();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [backup, setBackup] = useState<{ code: string; copy: RecoveryCopy }>();
  const [from, setFrom] = useState<RecoverySource>();
  const [recover, setRecover] = useState(location.hash === "#recover");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState<{ code: string; controller: AbortController }>();
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState<string>();
  const pair = STATIC ? undefined : scanned ?? new URLSearchParams(location.hash.slice(1)).get("pair");
  useEffect(() => () => pending?.controller.abort(), [pending]);
  const enter = () => {
    if (pair || recover) history.replaceState(null, "", BASE);
    location.reload();
  };
  const run = async (action: () => Promise<void>, replace = false) => {
    if (replace && saved && !confirm("Replace the identity saved here? Make sure you can get back into it: with its recovery code and one of its devices or its recovery file, or from another trusted browser." + await lastCopyWarning())) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
      setPending(undefined);
    } finally { setBusy(false); }
  };
  const join = async () => {
    if (!pair || !validPairRoot(pair)) throw new Error("Invalid pairing link.");
    const controller = new AbortController();
    const request = await requestApproval(controller.signal, pair);
    setPending({ code: request.code, controller });
    await request.done;
    enter();
  };
  const create = async () => {
    const result = await createAccountKey();
    if (result.saved) {
      setSaved(await savedIdentity());
      try { await onCreated(result.code); return; }
      catch { setError("Could not open the dashboard. Save your recovery code and file, then reload."); }
    }
    setBackup({ code: result.code, copy: result.copy });
    if (!result.saved) setError("This browser could not save your key. Save the code and the file now, and restore it in a browser with storage enabled.");
  };
  useEffect(() => {
    let active = true;
    void savedIdentity().then(key => {
      if (active) setSaved(key);
    }).catch(e => {
      if (active) setError(e.message);
    }).finally(() => {
      if (active) setChecked(true);
    });
    return () => { active = false; };
  }, []);
  if (!checked) return <main class="login"><span role="status">Opening Doroko…</span></main>;
  return <main class="login">
    <a class="login-brand" href="#" title="About Doroko"><Logo size={44} /><h1>Doroko</h1></a>
    <Card class="login-card"><div class="stack">
      {backup ? <>
        <strong>Save your recovery code and file</strong>
        <p>Together they restore full access. Keep them safe, and apart from each other.</p>
        <div class="mono recovery-code">{backup.code}</div>
        <Button onClick={() => download(`doroko-recovery-${backup.copy.acct.slice(0, 6)}.json`, recoveryFile(backup.copy))}>Save recovery file</Button>
        <Button onClick={() => void navigator.clipboard.writeText(backup.code).catch(() => setError("Select and copy the code manually."))}>Copy code</Button>
        <Button primary onClick={enter}>I saved both</Button>
      </> : pending ? <>
        <p>On the owner browser, open <b>Account → Account key → Review request</b> and enter this code.</p>
        <div class="mono recovery-code">{pending.code}</div>
        <Button onClick={() => pending.controller.abort()}>Cancel</Button>
      </> : pair ? <>
        <p>Only pair with a browser you trust.</p>
        <Button primary disabled={busy} onClick={() => void run(join, true)}>Pair this browser</Button>
        <a href={BASE}>Cancel</a>
      </> : recover ? <>
        <p class="small faint">Your devices keep an encrypted copy of your account. Your recovery code opens it, in this browser only.</p>
        <RecoveryFrom onChange={setFrom} />
        <Field label="Recovery code" id="code"><input id="code" class="mono" autocomplete="off" spellcheck={false} placeholder="8 groups of 4" value={code} onInput={e => setCode(e.currentTarget.value)} /></Field>
        <Button primary disabled={busy || !code.trim() || !fromReady(from)} onClick={() => void run(async () => { await trustWithRecoveryCode(code, true, from); happened("account.recover"); enter(); }, true)}>Restore identity</Button>
        <Button disabled={busy} onClick={() => { setRecover(false); setFrom(undefined); setError(""); }}>Back</Button>
      </> : <>
        {saved && <Button primary disabled={busy} onClick={() => void run(async () => { await resumeIdentity(); enter(); })}>Continue on this browser</Button>}
        <Button primary={!saved} disabled={busy} onClick={() => { happened("account.click"); void run(create, true); }}>{STATIC ? "Create new account (local)" : "Create new account"}</Button>
        {!STATIC && <Button disabled={busy} onClick={() => { setError(""); setScanning(true); }}>Scan QR code</Button>}
        <Button disabled={busy} onClick={() => setRecover(true)}>Use recovery code</Button>
        {STATIC ? <p class="small faint">This version has no server. Your account lives in this browser and on your devices, which it finds through public relays.</p> : <p class="small faint">To pair, scan the QR code or open the pairing link from your owner browser’s Account page.</p>}
      </>}
      {error && <p role="alert">{error}</p>}
    </div></Card>
    {scanning && <PairScanner onClose={() => setScanning(false)} onScan={root => { setScanning(false); setScanned(root); }} />}
  </main>;
}
