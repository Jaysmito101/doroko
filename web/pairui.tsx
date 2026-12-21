import { useEffect, useRef, useState } from "preact/hooks";
import { normalizePairCode } from "../shared/account.ts";
import { toast } from "./api.ts";
import { type PairStep, pairDevice } from "./accountkey.ts";
import { rememberDeviceKey } from "./devicekeys.ts";
import { Button, Field, Notice, Spinner } from "./ui.tsx";

/**
 * Pairing a device with the account, checked from both sides (web/accountkey.ts pairDevice): the device is told the account on the device
 * itself, and the browser verifies the code you enter from the device. Used by Add device (where the install command already told the device) and by
 * Account → Account key for devices added before.
 */
export function PairDevice({ deviceId, name, onDone }: { deviceId: string; name: string; onDone: () => void }) {
  const [step, setStep] = useState<PairStep | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const active = useRef(false);
  const done = (idpk: string) => {
    rememberDeviceKey(deviceId, name, idpk);
    toast(`${name} is authorized`);
    if (active.current) onDone();
  };
  const load = async () => {
    setError(""); setStep(null); setCode("");
    try {
      const next = await pairDevice(deviceId, name);
      if (!active.current) return;
      if (next.step === "authorized") done(next.idpk);
      else setStep(next);
    } catch (e) { if (active.current) setError((e as Error).message); }
  };
  useEffect(() => {
    active.current = true;
    void load();
    return () => { active.current = false; };
  }, [deviceId]);
  const answer = async () => {
    if (step?.step !== "confirm") return;
    setBusy(true);
    setError("");
    try { done(await step.finish(code)); }
    catch (e) { if (active.current) setError((e as Error).message); }
    finally { if (active.current) setBusy(false); }
  };
  if (error && !step) return <div class="stack"><Notice tone="warn">{error}</Notice><Button onClick={() => void load()}>Try again</Button></div>;
  if (!step) return <div class="pair-wait"><Spinner /><span class="faint small">Connecting to {name}…</span></div>;
  if (step.step === "trust") {
    const cmd = `doroko account trust ${step.code}`;
    return (
      <div class="stack">
        <p class="small">First tell <b>{name}</b> which account it belongs to. Run this on the device itself:</p>
        <pre class="codeblock">{cmd}</pre>
        <Button block icon="copy" onClick={() => void navigator.clipboard.writeText(cmd).then(() => toast("Copied"), () => toast("Select and copy it", true))}>Copy command</Button>
        <p class="faint xs">It prints a pairing code. Then continue here.</p>
        <Button primary block onClick={() => void load()}>I ran it</Button>
      </div>
    );
  }
  return (
    <form class="stack" onSubmit={(e) => { e.preventDefault(); void answer(); }}>
      <p class="small">Copy the pairing code from the install output or run <code>doroko account</code> on {name} to see it again.</p>
      <Field label="Pairing code from the device" id="device-pair-code">
        <input id="device-pair-code" class="mono" autoComplete="off" spellcheck={false} value={code} onInput={(e) => setCode(e.currentTarget.value)} />
      </Field>
      {error && <Notice tone="warn">{error}</Notice>}
      <Button primary block type="submit" disabled={busy || normalizePairCode(code).length !== 26}>{busy ? "Authorizing…" : "Authorize device"}</Button>
      {error && <Button ghost sm disabled={busy} onClick={() => void load()}>Reconnect to device</Button>}
    </form>
  );
}
