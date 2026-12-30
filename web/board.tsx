import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { CARD, CARD_STATES, PRIORITIES, eventText, inColumn, type Card, type CardEvent, type CardFile, type CardState, type Priority } from "../shared/channel.ts";
import { YOU } from "../shared/follow.ts";
import { ago, fmtSize, rpc, toast } from "./api.ts";
import { MediaCard, MediaThumb } from "./chat/bridgeblocks.tsx";
import { uploadFile } from "./chat/images.ts";
import { Icon } from "./icons.tsx";
import { RefAvatar } from "./persona.tsx";
import { Button, IconButton, Select, Sheet } from "./ui.tsx";

type Change = { id?: string; title?: string; note?: string; state?: CardState; priority?: Priority | null; who?: string; add?: string[]; drop?: string[]; remove?: true };
type Option = { value: string; label: string };
const STATES = Object.keys(CARD_STATES) as CardState[];
const LEVELS: Option[] = [{ value: "", label: "No priority" }, ...Object.entries(PRIORITIES).map(([value, label]) => ({ value, label }))];
const EMPTY = { todo: "Nothing waiting", doing: "Nobody is on anything", done: "Nothing finished yet" };

const filesOf = (l?: DataTransfer | null) => Array.from(l?.files ?? []);
/** Files to send, checked before anything is uploaded: null when they cannot go (said why). */
function sendable(files: File[], had: number): File[] | null {
  const big = files.find((f) => f.size > CARD.fileBytes);
  if (big) { toast(`${big.name} is larger than ${CARD.fileBytes / 1048576} MB`, true); return null; }
  if (files.length + had > CARD.files) { toast(`A card holds at most ${CARD.files} files`, true); return null; }
  return files.length ? files : null;
}
const upload = async (dev: string, files: File[]) => { const ids: string[] = []; for (const f of files) ids.push(await uploadFile(dev, f, f.name || "file", () => {})); return ids; };
const kindIcon = (kind: string) => kind.startsWith("image") ? "image" as const : kind.startsWith("video") ? "video" as const : "file" as const;

/** One file of an opened card. A video or document loads when it is opened. */
function Asset({ dev, f, onDrop }: { dev: string; f: CardFile; onDrop: () => void }) {
  const [open, setOpen] = useState(false);
  return <div class={"board-asset" + (open ? " open" : "")}>
    {f.kind === "image" ? <MediaThumb devId={dev} id={f.id} name={f.name} size={f.size} /> : open ? <MediaCard devId={dev} b={{ k: "media", ...f }} /> :
      <button type="button" class="board-chip" onClick={() => setOpen(true)}><Icon name={kindIcon(f.kind)} size={14} /><span class="truncate">{f.name}</span><span class="faint">{fmtSize(f.size)}</span></button>}
    <IconButton icon="x" label={`Remove ${f.name}`} onClick={onDrop} />
  </div>;
}

/** Who did what to a card, newest first. */
function History({ dev, thread, card, face }: { dev: string; thread: string; card: Card; face: (who: { id: string; name: string }) => ComponentChildren }) {
  const [log, setLog] = useState<CardEvent[]>(), [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    rpc<{ log: CardEvent[] }>(dev, "channel.history", { thread, id: card.id }).then((r) => { if (alive) { setLog(r.log); setErr(""); } }, (e) => { if (alive) setErr((e as Error).message); });
    return () => { alive = false; };
  }, [dev, thread, card.id, card.at]);
  return <section class="board-history" aria-label="History"><h4>History</h4>
    {err ? <p class="faint small">{err}</p> : !log ? <p class="faint small">Loading…</p> : <ol>{[...log].reverse().map((e, i) => <li key={log.length - i}>
      {face(e.by)}<span><b>{e.by.name}</b> {eventText(e)}{e.text && <q>{e.text}</q>}</span><time class="faint" dateTime={new Date(e.at).toISOString()} title={new Date(e.at).toLocaleString()}>{ago(e.at)}</time>
    </li>)}</ol>}
  </section>;
}

/** A card being written (`state`: the column it goes in) or changed. Files of a new one are sent with it, those of an old one at once. */
function CardForm({ dev, card, state: column, people, onSave, onClose, children }: { /** Under the buttons. */ children?: ComponentChildren; dev: string; card?: Card; state: CardState; people: Option[]; onSave: (c: Change) => Promise<boolean>; onClose: () => void }) {
  const was = { title: card?.title ?? "", note: card?.note ?? "", priority: card?.priority ?? "", who: card?.who?.id ?? "" };
  const [title, setTitle] = useState(was.title), [note, setNote] = useState(was.note), [state, setState] = useState(column), [priority, setPriority] = useState<string>(was.priority), [who, setWho] = useState(was.who), [files, setFiles] = useState<File[]>([]), [sure, setSure] = useState(false), [busy, setBusy] = useState(false);
  const first = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!card) first.current?.focus(); }, []);
  const known = !card?.who || people.some((p) => p.value === card.who!.id) ? people : [...people, { value: card.who.id, label: `${card.who.name} (left)` }];
  const run = async (f: () => Promise<boolean>, close: boolean) => { if (busy) return; setBusy(true); let ok = false; try { ok = await f(); } catch (e) { toast((e as Error).message, true); } if (ok && close) onClose(); else setBusy(false); };
  const save = () => {
    if (!title.trim()) return;
    const c: Change = { ...(title.trim() !== was.title ? { title: title.trim() } : {}), ...(note.trim() !== was.note ? { note: note.trim() } : {}), ...(!card || state !== card.state ? { state } : {}), ...(priority !== was.priority ? { priority: (priority || null) as Priority | null } : {}), ...(who !== was.who ? { who } : {}) };
    if (card && !Object.keys(c).length) return onClose();
    void run(async () => { const add = card ? [] : await upload(dev, files); return onSave({ ...(card ? { id: card.id } : {}), ...c, ...(add.length ? { add } : {}) }); }, true);
  };
  const attach = (l: File[]) => {
    const ok = sendable(l, card ? card.files?.length ?? 0 : files.length);
    if (!ok) return;
    if (card) void run(async () => onSave({ id: card.id, add: await upload(dev, ok) }), false); else setFiles([...files, ...ok]);
  };
  return <form class="board-edit" onSubmit={(e) => { e.preventDefault(); save(); }} onPaste={(e) => { const l = filesOf(e.clipboardData); if (l.length) { e.preventDefault(); attach(l); } }}
    onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }} onDrop={(e) => { e.preventDefault(); e.stopPropagation(); attach(filesOf(e.dataTransfer)); }}>
    <textarea ref={first} rows={2} aria-label="Title" value={title} maxLength={CARD.title} placeholder="What needs doing?" onInput={(e) => setTitle(e.currentTarget.value.replace(/\n/g, " "))} onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); save(); } }} />
    <textarea aria-label="Note" rows={card ? 3 : 2} value={note} maxLength={CARD.note} placeholder={card ? "Details, or the result" : "Details (optional)"} onInput={(e) => setNote(e.currentTarget.value)} />
    <div class="board-two">
      {card && <Select sm label="Column" value={state} onChange={(v) => setState(v as CardState)} options={STATES.map((s) => ({ value: s, label: CARD_STATES[s] }))} />}
      <Select sm label="Whose it is" value={who} onChange={setWho} options={known} />
      <Select sm label="Priority" value={priority} onChange={setPriority} options={LEVELS} />
    </div>
    {who !== was.who && who && who !== YOU && state !== "done" && <span class="faint small">{people.find((p) => p.value === who)?.label} is told in the channel and starts.</span>}
    {!!card?.files?.length && <div class="board-assets">{card.files.map((f) => <Asset key={f.id} dev={dev} f={f} onDrop={() => void run(() => onSave({ id: card.id, drop: [f.id] }), false)} />)}</div>}
    {files.length > 0 && <div class="board-assets">{files.map((f, i) => <div class="board-asset" key={i}><span class="board-chip"><Icon name={kindIcon(f.type)} size={14} /><span class="truncate">{f.name}</span><span class="faint">{fmtSize(f.size)}</span></span><IconButton icon="x" label={`Remove ${f.name}`} disabled={busy} onClick={() => setFiles(files.filter((x) => x !== f))} /></div>)}</div>}
    <div class="board-acts">
      <Button type="submit" sm primary disabled={busy || !title.trim()}>{busy ? "One moment…" : card ? "Save" : "Add card"}</Button><Button sm ghost onClick={onClose}>Cancel</Button>
      <IconButton icon="attach" label="Attach screenshots, videos or documents" disabled={busy} onClick={() => picker.current?.click()} />
      <input ref={picker} type="file" multiple hidden onChange={(e) => { const l = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ""; attach(l); }} />
      {card && <Button sm danger disabled={busy} onClick={() => sure ? void run(() => onSave({ id: card.id, remove: true }), true) : setSure(true)}>{sure ? "Really delete" : "Delete"}</Button>}
    </div>
    {children}
  </form>;
}

/** The board of a channel: three columns, side by side where there is room and swiped where not. Cards are dragged with a mouse, or moved on with their button. */
export function BoardSheet({ dev, meta, onClose, onChanged }: { dev: string; meta: ThreadSummary; onClose: () => void; onChanged: () => void }) {
  const [mine, setMine] = useState<Card[]>(), [open, setOpen] = useState(""), [adding, setAdding] = useState<CardState | "">(""), [over, setOver] = useState("");
  useEffect(() => setMine(undefined), [meta.board]); // what the device says wins over what the last change returned
  const cards = mine ?? meta.board ?? [], members = meta.participants ?? [];
  const people = [{ value: "", label: "Nobody yet" }, { value: YOU, label: "You" }, ...members.map((p) => ({ value: p.id, label: p.name }))];
  const put = async (c: Change) => {
    try { setMine((await rpc<{ board: Card[] }>(dev, "channel.card", { thread: meta.id, ...c })).board); onChanged(); return true; }
    catch (e) { toast((e as Error).message, true); onChanged(); return false; }
  };
  const face = (who: { id: string }) => { const p = members.find((x) => x.id === who.id); return p ? <RefAvatar dev={dev} p={p} size={18} /> : <span class={who.id === YOU ? "board-you" : "board-you gone"} aria-hidden="true">{who.id === YOU ? "Y" : "?"}</span>; };
  return <Sheet title={`#${meta.title} board`} onClose={onClose} large big>
    <div class="board">{STATES.map((s, i) => {
      const list = inColumn(cards, s), next = STATES[i + 1];
      return <section key={s} class={`board-col ${s}${over === s ? " over" : ""}`} aria-label={CARD_STATES[s]} onDragOver={(e) => { e.preventDefault(); setOver(s); }} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(""); }}
        onDrop={(e) => { e.preventDefault(); setOver(""); const c = cards.find((x) => x.id === e.dataTransfer?.getData("text/plain")); if (c && c.state !== s) void put({ id: c.id, state: s }); }}>
        <header><h3>{CARD_STATES[s]}</h3><span class="board-count">{list.length}</span><IconButton icon="plus" label={`Add a card to ${CARD_STATES[s]}`} onClick={() => { setOpen(""); setAdding(s); }} /></header>
        <div class="board-list">
          {adding === s && <CardForm key="new" dev={dev} state={s} people={people} onSave={put} onClose={() => setAdding("")} />}
          {!list.length && adding !== s && <p class="board-none">{EMPTY[s]}</p>}
          {list.map((c) => {
            if (open === c.id) return <CardForm key={c.id} dev={dev} card={c} state={c.state} people={people} onSave={put} onClose={() => setOpen("")}><History dev={dev} thread={meta.id} card={c} face={face} /></CardForm>;
            const live = s === "doing" && members.find((x) => x.id === c.who?.id)?.status === "working";
            return <div key={c.id} class={"board-card" + (live ? " live" : "")} draggable onDragStart={(e) => e.dataTransfer?.setData("text/plain", c.id)}>
              <button type="button" class="board-open" onClick={() => { setAdding(""); setOpen(c.id); }}>
                <span class="board-id">#{c.id}</span><b>{c.title}</b>{c.note && <span class="board-note">{c.note}</span>}
                {(c.priority || c.who || !!c.files?.length) && <span class="board-meta">
                  {c.priority && <span class={`board-pri ${c.priority}`}>{PRIORITIES[c.priority]}</span>}
                  {!!c.files?.length && <span class="board-clip" title={c.files.map((f) => f.name).join(", ")}><Icon name="attach" size={12} />{c.files.length}<span class="sr-only"> attached</span></span>}
                  {c.who && <span class="board-who">{face(c.who)}<span class="truncate">{c.who.id === YOU ? "You" : c.who.name}</span></span>}
                </span>}
              </button>
              {next && <IconButton icon={next === "done" ? "check" : "arrow-right"} label={`Move to ${CARD_STATES[next]}`} onClick={() => void put({ id: c.id, state: next })} />}
            </div>;
          })}
        </div>
      </section>;
    })}</div>
  </Sheet>;
}
