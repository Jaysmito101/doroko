import { useEffect, useState } from "preact/hooks";
import { ROOM, type RoomFile } from "../shared/desk.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { Markdown } from "./chat/Markdown.tsx";
import { Icon } from "./icons.tsx";
import { flipFolder, openFolders, treeRows } from "./roomtree.ts";
import { Button, Empty, ErrorBox, IconButton, Notice, Spinner } from "./ui.tsx";

/** What an agent keeps in its own folder on a device (daemon/rooms.ts): looking at it, editing it, saving a copy, deleting. */
type Listing = { files: RoomFile[]; bytes: number; more: boolean };
type Piece = { size: number; at: number; data: string };
const IMAGE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif", svg: "image/svg+xml" };
const endOf = (path: string) => (path.split(".").pop() ?? "").toLowerCase();
export const sizeText = (n: number) => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
const bytesOf = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const piece = (dev: string, persona: string, path: string, offset: number) => rpc<Piece>(dev, "desk.room.read", { persona, path, offset });

async function whole(dev: string, persona: string, path: string): Promise<Uint8Array[]> {
  const parts: Uint8Array[] = [];
  for (let at = 0, size = 1; at < size;) {
    const p = await piece(dev, persona, path, at), b = bytesOf(p.data);
    size = p.size; if (!b.length) { if (at < size) throw new Error("the file changed while it was read: try again"); break; }
    parts.push(b); at += b.length;
  }
  return parts;
}
/** Copies all of it to another device, before the agent moves there. Nothing is removed here. */
export async function copyRoom(from: string, to: string, persona: string): Promise<void> {
  const { files, more } = await rpc<Listing>(from, "desk.room", { persona });
  if (more) throw new Error("it keeps too many files to move: delete some on its page first");
  for (const f of files) for (let at = 0, last = false; !last;) {
    const p = await piece(from, persona, f.path, at), n = bytesOf(p.data).length;
    last = at + n >= p.size;
    if (!n && !last) throw new Error(`${f.path} could not be read`);
    await rpc(to, "desk.room.put", { persona, path: f.path, offset: at, data: p.data, last });
    at += n;
  }
}

/** A text that can be edited where it is shown. `onSave` throws what is wrong with it; what was written then stays. */
export function TextFile({ text, md, onSave }: { text: string; md?: boolean; onSave?: (text: string) => Promise<void> }) {
  const [draft, setDraft] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const save = async () => { setBusy(true); try { if (draft !== text) await onSave!(draft!); setDraft(null); } catch (e) { toast((e as Error).message, true); } setBusy(false); };
  if (draft !== null) return <form class="room-edit" onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <textarea value={draft} aria-label="Text of the file" spellcheck={false} onInput={(e) => setDraft(e.currentTarget.value)} />
    <div class="row-actions"><Button type="submit" primary disabled={busy}>{busy ? "Saving…" : "Save"}</Button><Button disabled={busy} onClick={() => setDraft(null)}>Cancel</Button></div>
  </form>;
  return <div class="room-file">{onSave && <Button sm icon="pencil" class="room-pencil" onClick={() => setDraft(text)}>Edit</Button>}
    {md ? <div class="reply"><Markdown text={text} /></div> : <pre class="room-text">{text || "(empty)"}</pre>}</div>;
}
const toBase64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };

function RoomFileView({ dev, persona, file, check, onSaved }: { dev: string; persona: string; file: RoomFile; check?: (path: string, text: string) => void; onSaved: () => void }) {
  const [again, setAgain] = useState(0), [got, setGot] = useState<{ text?: string; at?: number; cut?: boolean; image?: string; none?: string }>(), [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const mime = IMAGE[endOf(file.path)];
    void (async () => {
      if (mime) {
        if (file.size > 12 * 1024 * 1024) return { none: "This picture is too big to show here. Save a copy to look at it." };
        const url = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onerror = () => no(new Error("could not be shown")); r.onload = () => ok(String(r.result)); void whole(dev, persona, file.path).then((b) => r.readAsDataURL(new Blob(b as BlobPart[], { type: mime })), no); });
        return { image: url };
      }
      const p = await piece(dev, persona, file.path, 0), b = bytesOf(p.data);
      return b.includes(0) ? { none: "This is not a text file. Save a copy to open it." } : { text: new TextDecoder().decode(b), at: p.at, cut: p.size > b.length };
    })().then((g) => { if (alive) setGot(g); }, (e) => { if (alive) setError((e as Error).message); });
    return () => { alive = false; };
  }, [dev, persona, file.path, file.at, again]);
  if (error) return <ErrorBox msg={error} />;
  if (!got) return <Spinner />;
  if (got.image) return <img class="room-image" src={got.image} alt={file.path} />;
  if (got.text === undefined) return <Notice>{got.none}</Notice>;
  const save = async (text: string) => {
    check?.(file.path, text);
    const b = new TextEncoder().encode(text); if (b.length > ROOM.chunk) throw new Error("That is too long to save here");
    await rpc(dev, "desk.room.put", { persona, path: file.path, offset: 0, data: toBase64(b), last: true, was: got.at });
    setAgain((n) => n + 1); onSaved();
  };
  return <>{got.cut && <Notice>Only the beginning is shown.</Notice>}<TextFile text={got.text} md={endOf(file.path) === "md"} onSave={got.cut ? undefined : save} /></>;
}

/** Its files, in its profile. `first`: the one that is open to begin with. `check` throws when a text cannot be saved as that file. */
export function RoomFiles({ dev, device, persona, name, first, check, onSaved }: { dev: string; device: string; persona: string; name: string; first?: string; check?: (path: string, text: string) => void; onSaved?: () => void }) {
  const list = useLoad<Listing>(() => rpc(dev, "desk.room", { persona }), [dev, persona]), [open, setOpen] = useState<RoomFile | null>(null), [begun, setBegun] = useState(!first);
  useEffect(() => { if (begun || !list.data) return; setBegun(true); setOpen(list.data.files.find((f) => f.path === first) ?? null); }, [list.data, begun]);
  const [folders, setFolders] = useState(() => openFolders(persona)); // closed until opened, then as they were left
  useEffect(() => setFolders(openFolders(persona)), [persona]);
  const save = async (f: RoomFile) => {
    try {
      const url = URL.createObjectURL(new Blob(await whole(dev, persona, f.path) as BlobPart[])), a = document.createElement("a");
      a.href = url; a.download = f.path.split("/").pop()!; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) { toast((e as Error).message, true); }
  };
  const remove = async (f: RoomFile) => {
    if (!confirm(`Delete ${f.path}? ${name} will not have it any more.`)) return;
    try { await rpc(dev, "desk.room.delete", { persona, path: f.path }); setOpen(null); list.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  if (open) return <>
    <div class="room-bar"><Button sm icon="chevron-left" onClick={() => setOpen(null)}>All files</Button><b class="truncate">{open.path}</b><span class="faint small">{sizeText(open.size)} · {new Date(open.at).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
      <IconButton icon="download" label="Save a copy" onClick={() => void save(open)} /><IconButton icon="trash" label="Delete" onClick={() => void remove(open)} /></div>
    <RoomFileView key={open.path} dev={dev} persona={persona} file={open} check={check} onSaved={() => { list.reload(); onSaved?.(); }} />
  </>;
  const l = list.data;
  return <>
    {list.error ? <ErrorBox msg={list.error} retry={list.reload} /> : !l || !begun ? <Spinner /> : !l.files.length
      ? <Empty icon="folder" title="Nothing here yet">Lists, tables, documents and pictures {name} keeps for itself show up here. Ask it to keep track of something.</Empty>
      : <><ul class="room-list">{treeRows(l.files, (f) => folders.includes(f)).map((r) => <li key={r.path} style={{ "--depth": String(r.depth) }}>{"file" in r
          ? <button type="button" title={r.path} onClick={() => setOpen(r.file)}><Icon name={IMAGE[endOf(r.path)] ? "image" : "file"} size={15} /><span class="truncate">{r.name}</span><span class="faint xs">{sizeText(r.file.size)}</span></button>
          : <button type="button" class="room-folder" aria-expanded={r.open} onClick={() => setFolders((was) => flipFolder(persona, was, r.path))}><Icon name={r.open ? "folder-open" : "folder"} size={15} /><span class="truncate">{r.name}</span><span class="faint xs">{r.count}</span><Icon name={r.open ? "chevron-down" : "chevron-right"} size={13} /></button>}</li>)}</ul>
        <p class="faint small">{l.files.length}{l.more ? "+" : ""} files, {sizeText(l.bytes)} of {ROOM.bytes / 1024 / 1024} MB, on {device}. Separate from all your workspaces.</p></>}
  </>;
}
