import { useEffect, useRef, useState } from "preact/hooks";
import { backupName, checkPassword, newPassword } from "../shared/backup.ts";
import { api, toast, useLoad } from "./api.ts";
import { backUp, notNow, type BackupDevice, type Progress } from "./backup.ts";
import { diskSize } from "./storagemodel.ts";
import { Button, Card, ErrorBox, Field, LinkButton, Notice, Section, Sheet, Spinner } from "./ui.tsx";

/** Account → Backup: what Doroko keeps on the devices, in one encrypted file. */
export function Backups() {
  const [open, setOpen] = useState(false);
  return <Section title="Backup" action={<Button sm icon="download" onClick={() => setOpen(true)}>Back up devices</Button>}>
    <Card class="stack">
      <p class="faint small">Saves your chats, channels, agents with their homes, notes, schedules and settings from all your devices in one encrypted file. Your repositories are not in it.</p>
      <p class="faint small">To put it back, run <code>doroko restore &lt;file&gt;</code> on the device. To also save a device's own keys, run <code>doroko backup</code> there.</p>
    </Card>
    {open && <BackupSheet onClose={() => setOpen(false)} />}
  </Section>;
}

function BackupSheet({ onClose }: { onClose: () => void }) {
  const { data, error, loading, reload } = useLoad(async () => {
    const r = await api<BackupDevice[]>("/api/devices");
    if (!r.ok) throw new Error("Could not load your devices");
    return r.data;
  }, []);
  const [off, setOff] = useState<Set<string>>(new Set()), [password, setPassword] = useState(newPassword), [busy, setBusy] = useState(false);
  const [at, setAt] = useState<Record<string, Progress>>({}), [file, setFile] = useState<{ url: string; name: string; size: number } | null>(null), stop = useRef(false);
  useEffect(() => () => { stop.current = true; }, []);
  useEffect(() => () => { if (file) setTimeout(() => URL.revokeObjectURL(file.url), 60_000); }, [file]);
  const chosen = (data ?? []).filter((d) => !notNow(d) && !off.has(d.id)), failed = chosen.filter((d) => at[d.id]?.state === "failed"), missing = chosen.filter((d) => at[d.id]?.left?.length);

  const run = async () => {
    let good: string;
    try { good = checkPassword(password); } catch (e) { toast((e as Error).message, true); return; }
    stop.current = false; setBusy(true); setFile(null); setAt({});
    try {
      const blob = await backUp(chosen, good, (id, p) => setAt((x) => ({ ...x, [id]: p })), () => stop.current);
      if (stop.current) return;
      if (!blob) { toast("No device could be backed up", true); return; }
      const f = { url: URL.createObjectURL(blob), name: backupName(chosen.length === 1 ? chosen[0]!.name : "all-devices"), size: blob.size }, a = document.createElement("a");
      setPassword(good); setFile(f);
      a.href = f.url; a.download = f.name; a.click();
    } catch (e) { toast((e as Error).message, true); }
    finally { setBusy(false); }
  };
  const line = (d: BackupDevice) => {
    const p = at[d.id], why = notNow(d);
    return why || (!p ? "Ready" : p.state === "waiting" ? "Waiting…" : p.state === "failed" ? `Failed: ${p.error}` : p.state === "saving" ? `Saving… ${diskSize(p.got)}` : `Saved ${p.files} files, ${diskSize(p.got)}`);
  };
  const close = () => { if (!busy || confirm("Stop the backup?")) onClose(); };
  return <Sheet title="Back up devices" onClose={close}>
    <div class="stack">
      {loading && !data && <Spinner />}
      {error && <ErrorBox msg={error} retry={reload} />}
      {data && <div class="list">{data.map((d) => <label class="item" key={d.id}>
        <input type="checkbox" checked={!notNow(d) && !off.has(d.id)} disabled={busy || !!notNow(d)} onChange={(e) => { const on = e.currentTarget.checked; setFile(null); setAt({}); setOff((x) => { const n = new Set(x); if (on) n.delete(d.id); else n.add(d.id); return n; }); }} />
        <span class="item-main"><span class="item-title">{d.name}</span><span class="item-sub" role="status">{line(d)}</span></span>
      </label>)}</div>}
      <Field label="Password of the backup" id="backup-password" hint="Save it somewhere safe. Nobody can open the backup without it, and Doroko does not keep it.">
        <input id="backup-password" class="mono" autocomplete="off" autocapitalize="off" spellcheck={false} value={password} disabled={busy || !!file} onInput={(e) => setPassword(e.currentTarget.value)} />
      </Field>
      <Button block icon="copy" onClick={() => void navigator.clipboard.writeText(password).then(() => toast("Copied"), () => toast("Select and copy it instead", true))}>Copy password</Button>
      {failed.length > 0 && !busy && <Notice tone="warn"><b>Not in the file:</b> {failed.map((d) => d.name).join(", ")}</Notice>}
      {missing.length > 0 && <Notice tone="warn"><b>Some files could not be read:</b> {missing.map((d) => `${d.name}: ${at[d.id]!.left!.join(", ")}`).join("; ")}</Notice>}
      {file
        ? <LinkButton block href={file.url} download={file.name}>Save the file again ({diskSize(file.size)})</LinkButton>
        : <Button primary block disabled={busy || !chosen.length} onClick={() => void run()}>{busy ? "Backing up… keep this open" : `Back up ${chosen.length} device${chosen.length === 1 ? "" : "s"}`}</Button>}
    </div>
  </Sheet>;
}
