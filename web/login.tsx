import { useEffect, useState } from "preact/hooks";
import { createAccountKey, requestApproval, resumeIdentity, savedIdentity, trustWithRecoveryCode } from "./accountkey.ts";
import { Logo } from "./icons.tsx";
import { PairScanner } from "./pairqr.tsx";
import { validPairRoot } from "./pairlink.ts";
import { Button, Card, Field } from "./ui.tsx";

export function Login({ onCreated }: { onCreated: (code: string) => Promise<void> }) {
  const [saved, setSaved] = useState<string>();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [backup, setBackup] = useState("");
  const [recover, setRecover] = useState(location.hash === "#recover");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState<{ code: string; controller: AbortController }>();
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState<string>();
  const pair = scanned ?? new URLSearchParams(location.hash.slice(1)).get("pair");
  useEffect(() => () => pending?.controller.abort(), [pending]);
  const enter = () => {
    if (pair || recover) history.replaceState(null, "", "/");
    location.reload();
  };
  const run = async (action: () => Promise<void>, replace = false) => {
    if (replace && saved && !confirm("Replace the identity saved here? Make sure you have its recovery code.")) return;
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
      catch { setError("Could not open the dashboard. Save your recovery code and reload."); }
    }
    setBackup(result.code);
    if (!result.saved) setError("This browser could not save your key. Save the code now and restore it in a browser with storage enabled.");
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
    <div class="login-brand"><Logo size={44} /><h1>Doroko</h1></div>
    <Card class="login-card"><div class="stack">
      {backup ? <>
        <strong>Save your recovery code</strong>
        <p>This code restores full access. Store it somewhere safe before continuing.</p>
        <div class="mono recovery-code">{backup}</div>
        <Button onClick={() => void navigator.clipboard.writeText(backup).catch(() => setError("Select and copy the code manually."))}>Copy code</Button>
        <Button primary onClick={enter}>I saved it</Button>
      </> : pending ? <>
        <p>On the owner browser, open <b>Account → Account key → Review request</b> and enter this code.</p>
        <div class="mono recovery-code">{pending.code}</div>
        <Button onClick={() => pending.controller.abort()}>Cancel</Button>
      </> : pair ? <>
        <p>Only pair with a browser you trust.</p>
        <Button primary disabled={busy} onClick={() => void run(join, true)}>Pair this browser</Button>
        <a href="/">Cancel</a>
      </> : recover ? <>
        <Field label="Recovery code" id="code"><input id="code" autocomplete="off" value={code} onInput={e => setCode(e.currentTarget.value)} /></Field>
        <Button primary disabled={busy} onClick={() => void run(async () => { await trustWithRecoveryCode(code, true); enter(); }, true)}>Restore identity</Button>
        <Button disabled={busy} onClick={() => setRecover(false)}>Back</Button>
      </> : <>
        {saved && <Button primary disabled={busy} onClick={() => void run(async () => { await resumeIdentity(); enter(); })}>Continue on this browser</Button>}
        <Button primary={!saved} disabled={busy} onClick={() => void run(create, true)}>Create new account</Button>
        <Button disabled={busy} onClick={() => { setError(""); setScanning(true); }}>Scan QR code</Button>
        <Button disabled={busy} onClick={() => setRecover(true)}>Use recovery code</Button>
        <p class="small faint">To pair, scan the QR code or open the pairing link from your owner browser’s Account page.</p>
      </>}
      {error && <p role="alert">{error}</p>}
    </div></Card>
    {scanning && <PairScanner onClose={() => setScanning(false)} onScan={root => { setScanning(false); setScanned(root); }} />}
  </main>;
}
