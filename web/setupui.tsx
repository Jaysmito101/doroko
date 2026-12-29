import { useEffect, useState } from "preact/hooks";
import { PUBLIC_RELAYS } from "../shared/meet.ts";
import { validSetupCode } from "../shared/setup.ts";
import { localState, myAccountCode } from "./accountkey.ts";
import { toast } from "./api.ts";
import { happened } from "./usage.ts";
import { appAddress, BASE, FIRST_RELAYS, RELEASES, STATIC } from "./build.ts";
import { setupDevice } from "./setupdevice.ts";
import { Button, Field, Notice, Segmented, Sheet, Spinner } from "./ui.tsx";

type Platform = "windows" | "unix" | "have";
const here = (): Platform => /Win/i.test(navigator.platform) ? "windows" : "unix";
/** Whether this app can install Doroko: it comes with an installer once there is a signed release. */
const hasInstaller = () => fetch(BASE + "release.sig.json", { cache: "no-cache" }).then((r) => r.ok, () => false);

/** Devices → Add device, for one that uses no Doroko server: a command to run there, then the one-time code it prints. */
export function SetupDevice({ onClose, onServer }: { onClose: () => void; onServer?: () => void }) {
  const [account, setAccount] = useState<string | null>(null), [installer, setInstaller] = useState(true), [plat, setPlat] = useState<Platform>(here);
  const [code, setCode] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { void (async () => {
    const [acct, local, can] = await Promise.all([myAccountCode(), localState(), hasInstaller()]);
    if (!acct || !local.hasRoot) { setError("Adding a device takes the account key. Do it in the browser that holds it, or enter your recovery code in Account first."); return; }
    if (!can) { setInstaller(false); setPlat("have"); }
    setAccount(acct);
  })().catch((e: Error) => setError(e.message)); }, []);
  const own = FIRST_RELAYS.join() === PUBLIC_RELAYS.join() ? "" : FIRST_RELAYS.map((r) => ` --relay ${r}`).join("");
  const site = appAddress(), command = !account ? "" : plat === "windows" ? `$env:DOROKO_ACCOUNT='${account}'; irm ${site}install.ps1 | iex`
    : plat === "unix" ? `curl -fsSL ${site}install.sh | DOROKO_ACCOUNT='${account}' sh` : `doroko setup ${account}${own}`;
  const copy = () => void navigator.clipboard.writeText(command).then(() => { happened("device.command"); toast("Copied"); }, () => toast("Select and copy it", true));
  const add = async () => {
    setBusy(true); setError("");
    try { const d = await setupDevice(code); happened("device.add"); toast(`${d.name} is added`); onClose(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <Sheet title={onServer ? "Add device without the server" : "Add device"} onClose={onClose}>
    {!account ? error ? <Notice tone="warn">{error}</Notice> : <Spinner /> : <>
      {installer ? <Segmented label="The device" value={plat} onChange={setPlat} options={[["windows", "Windows"], ["unix", "Linux or macOS"], ["have", "Has Doroko"]]} />
        : <Notice>{RELEASES ? <>There is no release to install from here yet. Get Doroko from <a href={RELEASES} target="_blank" rel="noreferrer">its releases</a> first.</> : "Install Doroko on the device first: this page comes without an installer."}</Notice>}
      <ol class="steps-list small">
        <li>Run this on the device{plat === "windows" ? ", in PowerShell" : ""}.</li>
        <li>Enter the code it prints at the end. It works once, for 10 minutes.</li>
      </ol>
      <pre class="codeblock">{command}</pre>
      <Button block icon="copy" onClick={copy}>Copy command</Button>
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <Field label="Code from the device" id="setup-code">
          <input id="setup-code" class="mono" autocomplete="off" autocapitalize="characters" spellcheck={false} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX" value={code} onInput={(e) => setCode(e.currentTarget.value)} />
        </Field>
        {error && <Notice tone="warn">{error}</Notice>}
        <Button primary block type="submit" disabled={busy || !validSetupCode(code)}>{busy ? "Adding…" : "Add device"}</Button>
      </form>
      <p class="faint xs">Public relays introduce the two and cannot read anything.{STATIC ? "" : " This device then uses the Doroko server only to download updates you approve."}</p>
      {onServer && <Button ghost sm disabled={busy} onClick={onServer}>Use the server instead</Button>}
    </>}
  </Sheet>;
}
