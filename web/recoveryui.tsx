import { useState } from "preact/hooks";
import { validDeviceCode } from "../shared/recovery.ts";
import { STATIC } from "./build.ts";
import { toast } from "./api.ts";
import { recoveryState, takeRecoveryFile, type RecoverySource } from "./accountkey.ts";
import { Button, Field, Segmented } from "./ui.tsx";

/** Getting the recovery copy into a browser that has none: from a device, or the file its owner saved. */
export function RecoveryFrom({ onChange }: { onChange: (from: RecoverySource | undefined) => void }) {
  const [by, setBy] = useState<"device" | "file">("device"), [code, setCode] = useState("");
  const pick = async (input: HTMLInputElement) => {
    const f = input.files?.[0];
    try { onChange(f && { file: f.size < 200_000 ? await f.text() : "" }); } catch { onChange(undefined); toast("Could not read that file", true); }
  };
  return <>
    <Segmented label="Where your recovery copy is" value={by} options={[["device", "From a device"], ["file", "From a file"]]} onChange={(v) => { setBy(v); setCode(""); onChange(undefined); }} />
    {by === "device"
      ? <Field label="Code from your device" id="device-code">
          <input id="device-code" class="mono" autocomplete="off" spellcheck={false} value={code} placeholder={STATIC ? "XXXX-XXXX-XXXX-XXXX-XXXX" : "XXXX-XXXX-XXXX"}
            onInput={(e) => { const v = e.currentTarget.value; setCode(v); onChange(v.trim() ? { device: v } : undefined); }} />
          <div class="hint">On any of your devices, {STATIC ? <>run <code>doroko account recover --relays</code> and leave it open. It prints a code that works once: 5 groups of 4.</> : <>run <code>doroko account recover</code>. It prints a code that works once: 3 or 5 groups of 4.</>}</div>
        </Field>
      : <Field label="Recovery file" id="recovery-file" {...(STATIC ? { hint: "The file has your account, but not where your devices are. If one of them is still running, get your account from it instead." } : {})}><input id="recovery-file" type="file" accept=".json,application/json" onChange={(e) => void pick(e.currentTarget)} /></Field>}
  </>;
}
/** Enough to try: a whole device code, a file, or nothing (a server from before 0.5.16 may still have the copy). */
export const fromReady = (from: RecoverySource | undefined) => !from || "file" in from || validDeviceCode(from.device);

export function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" })), a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
export function SaveRecoveryFile({ onSaved, primary }: { onSaved?: () => void; primary?: boolean }) {
  const save = async () => {
    try { const f = await takeRecoveryFile(); download(f.name, f.text); onSaved?.(); }
    catch (e) { toast((e as Error).message, true); }
  };
  return <Button sm primary={primary} onClick={() => void save()}>Save recovery file</Button>;
}

/** What to add to a question before the last known place of the recovery copy goes (`without`: a device about to be removed), or "". */
export async function lastCopyWarning(without?: string): Promise<string> {
  const r = await recoveryState().catch(() => undefined);
  if (!r?.here || r.file || r.onServer || r.devices.some((d) => d !== without)) return "";
  if (without) return r.devices.length ? "\n\nIt is the only device with your recovery copy. Save the recovery file first (Account → Account key), or losing your browsers means losing the account." : "";
  return "\n\nNo device of yours is known to have your recovery copy, and it was not saved as a file. Unless another browser of yours is trusted, the account is gone for good.";
}
