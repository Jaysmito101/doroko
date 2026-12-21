import { useEffect, useState } from "preact/hooks";
import { createAccountKey, requestApproval, resumeIdentity, savedIdentity, trustWithRecoveryCode } from "./accountkey.ts";
import { Logo } from "./icons.tsx";
import { Button, Card, Field } from "./ui.tsx";

export function Login() {
  const [saved, setSaved] = useState<string>();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [backup, setBackup] = useState("");
  const [recover, setRecover] = useState(false);
  const [code, setCode] = useState("");
  const [legacy, setLegacy] = useState("");
  const [pending, setPending] = useState<{ code: string; controller: AbortController }>();
  const params = new URLSearchParams(location.hash.slice(1));
  const claim = params.get("claim") ?? undefined;
  const pair = params.get("pair");
  useEffect(() => { void savedIdentity().then(setSaved).catch(e => setError(e.message)).finally(() => setChecked(true)); }, []);
  useEffect(() => () => pending?.controller.abort(), [pending]);
  const enter = () => {
    if (pair || claim) history.replaceState(null, "", "/");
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
    if (!pair || !/^[a-f0-9]{64}$/.test(pair)) throw new Error("Invalid pairing link.");
    const controller = new AbortController();
    const request = await requestApproval(controller.signal, pair);
    setPending({ code: request.code, controller });
    await request.done;
    enter();
  };
  const create = async () => {
    const result = await createAccountKey(claim);
    setBackup(result.code);
    if (claim) history.replaceState(null, "", "/");
    if (!result.saved) setError("This browser could not save your key. Save the code now and restore it in a browser with storage enabled.");
  };
  if (!checked) return null;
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
        <p>Enter this code on the browser that sent the link.</p>
        <div class="mono recovery-code">{pending.code}</div>
        <Button onClick={() => pending.controller.abort()}>Cancel</Button>
      </> : pair ? <>
        <p>Only pair with a browser you trust.</p>
        <Button primary disabled={busy} onClick={() => void run(join, true)}>Pair this browser</Button>
        <a href="/">Cancel</a>
      </> : recover ? <>
        <Field label="Recovery code" id="code"><input id="code" autocomplete="off" value={code} onInput={e => setCode(e.currentTarget.value)} /></Field>
        <details><summary>Identity created before password retirement</summary>
          <Field label="Original username" id="legacy"><input id="legacy" value={legacy} onInput={e => setLegacy(e.currentTarget.value)} /></Field>
        </details>
        <Button primary disabled={busy} onClick={() => void run(async () => { await trustWithRecoveryCode(code, legacy.trim()); enter(); }, true)}>Restore identity</Button>
        <Button disabled={busy} onClick={() => setRecover(false)}>Back</Button>
      </> : <>
        {saved && !claim && <Button primary disabled={busy} onClick={() => void run(async () => { await resumeIdentity(); enter(); })}>Continue on this browser</Button>}
        <Button primary={!saved || !!claim} disabled={busy} onClick={() => void run(create, true)}>{claim ? "Migrate to a key" : "Create identity"}</Button>
        {!claim && <>
          <Button disabled={busy} onClick={() => setRecover(true)}>Use recovery code</Button>
          <p class="small faint">Already use Doroko? Open Account on your owner browser, select Copy browser pairing link and open the link here.</p>
        </>}
      </>}
      {error && <p role="alert">{error}</p>}
    </div></Card>
  </main>;
}
