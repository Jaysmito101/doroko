import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { PULL_URL } from "../shared/channelflow.ts";
import { CARD, CARD_STATES, PRIORITIES, eventText, needing, quickMoveState, type Card, type CardEvent, type CardFile, type CardState, type Priority } from "../shared/channel.ts";
import { YOU } from "../shared/follow.ts";
import { ago, fmtSize, rpc, toast } from "./api.ts";
import { MediaCard, MediaThumb } from "./chat/bridgeblocks.tsx";
import { uploadFile } from "./chat/images.ts";
import { boardColumns, columnShare, isFiltered, NO_FILTER, NO_PRIORITY, NOBODY, STATES, type BoardFilter, type BoardSort } from "./boardmodel.ts";
import { Icon } from "./icons.tsx";
import { useFlag } from "./prefs.ts";
import { href } from "./router.ts";
import { RefAvatar } from "./persona.tsx";
import { FinishSheet, finishAct, finishName } from "./boardfinish.tsx";
import { ChannelReview, Rounds, cardFlow, type CardDetail } from "./channelreview.tsx";
import { Markdown } from "./chat/Markdown.tsx";
import { Badge, Button, IconButton, Segmented, Select, Sheet, useDesktop } from "./ui.tsx";

type Change = { id?: string; title?: string; note?: string; state?: CardState; priority?: Priority | null; who?: string; after?: string[]; add?: string[]; drop?: string[]; remove?: true };
type Option = { value: string; label: string };
const LEVELS: Option[] = [{ value: "", label: "No priority" }, ...Object.entries(PRIORITIES).map(([value, label]) => ({ value, label }))];
const EMPTY = { todo: "Nothing waiting", doing: "Nobody is on anything", review: "No revisions to review", done: "Nothing finished yet", cancelled: "No cancelled cards" };
const SORTS: { value: BoardSort; label: string }[] = [{ value: "priority", label: "Priority first" }, { value: "newest", label: "Newest first" }, { value: "oldest", label: "Oldest first" }, { value: "updated", label: "Last changed" }];
const BOARD_BATCH = 40;
const newBoardPages = () => Object.fromEntries(STATES.map((s) => [s, BOARD_BATCH])) as Record<CardState, number>;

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

/** What people asked for on the card's pull request, as its agent gets it. */
function FromGitHub({ card }: { card: Card }) {
  const { asks, pr } = card.flow ?? {};
  if (!asks && !pr?.held) return null;
  return <section class="board-linked" aria-label="From GitHub"><h4>From GitHub</h4>
    {asks?.list.map((a) => <div key={a.n}><p class="small faint">{a.by}{a.file && ` · ${a.file}${a.line ? `:${a.line}` : ""}`}{a.outside && " · from outside, put in other words by a check"}</p><div class="round-text"><Markdown text={a.text} /></div></div>)}
    {!!pr?.held && <p class="small faint">{pr.held === 1 ? "1 comment from outside was" : pr.held + " comments from outside were"} kept from the agents: {pr.held === 1 ? "it was" : "they were"} not clearly about the code. {PULL_URL.test(pr.url) && <a href={pr.url} target="_blank" rel="noreferrer">Read on GitHub</a>}</p>}
  </section>;
}

/** What a card waits for, or what waits for it. */
const Linked = ({ title, cards, onOpen }: { title: string; cards: Card[]; onOpen: (id: string) => void }) => !cards.length ? null : <section class="board-linked" aria-label={title}><h4>{title}</h4>
  <div class="board-assets">{cards.map((c) => <Button sm class="board-link" key={c.id} icon={c.state === "done" ? "check" : c.state === "cancelled" ? "x" : "history"} onClick={() => onOpen(c.id)}><span class="truncate">#{c.id} {c.title}</span><span class="faint">{CARD_STATES[c.state]}</span></Button>)}</div></section>;
/** A card being written (`state`: the column it goes in) or changed. Files of a new one are sent with it, those of an old one at once. */
function CardForm({ dev, card, cards, state: column, people, onSave, onClose, children }: { /** Under the buttons. */ children?: ComponentChildren; dev: string; card?: Card; /** The whole board. */ cards: Card[]; state: CardState; people: Option[]; onSave: (c: Change) => Promise<boolean>; onClose: () => void }) {
  const was = { title: card?.title ?? "", note: card?.note ?? "", priority: card?.priority ?? "", who: card?.who?.id ?? "" };
  const [title, setTitle] = useState(was.title), [note, setNote] = useState(was.note), [state, setState] = useState(column), [priority, setPriority] = useState<string>(was.priority), [who, setWho] = useState(was.who), [files, setFiles] = useState<File[]>([]), [sure, setSure] = useState(false), [busy, setBusy] = useState(false);
  const before = (card?.after ?? []).filter((id) => cards.some((c) => c.id === id)), [after, setAfter] = useState(before);
  const late = useMemo(() => card ? needing(cards, card.id) : new Set<string>(), [cards, card?.id]);
  const possible = cards.filter((c) => c.id !== card?.id && !after.includes(c.id) && !late.has(c.id) && c.state !== "done" && c.state !== "cancelled");
  const first = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!card) first.current?.focus(); }, []);
  const known = !card?.who || people.some((p) => p.value === card.who!.id) ? people : [...people, { value: card.who.id, label: `${card.who.name} (left)` }];
  const run = async (f: () => Promise<boolean>, close: boolean) => { if (busy) return; setBusy(true); let ok = false; try { ok = await f(); } catch (e) { toast((e as Error).message, true); } if (ok && close) onClose(); else setBusy(false); };
  const save = () => {
    if (!title.trim()) return;
    const c: Change = { ...(title.trim() !== was.title ? { title: title.trim() } : {}), ...(note.trim() !== was.note ? { note: note.trim() } : {}), ...(!card || state !== card.state ? { state } : {}), ...(priority !== was.priority ? { priority: (priority || null) as Priority | null } : {}), ...(who !== was.who ? { who } : {}), ...(after.join() !== before.join() ? { after } : {}) };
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
      {card && <Select sm label="Column" value={state} onChange={(v) => setState(v as CardState)} options={STATES.filter((s) => card.state === "cancelled" ? s === "cancelled" : s !== "cancelled").map((s) => ({ value: s, label: CARD_STATES[s] }))} />}
      <Select sm label="Whose it is" value={who} onChange={setWho} disabled={card?.state === "cancelled"} options={known} />
      <Select sm label="Priority" value={priority} onChange={setPriority} options={LEVELS} />
    </div>
    {(possible.length > 0 || after.length > 0) && after.length < CARD.after && <Select sm search label="Waits for" value="" placeholder={after.length ? "Waits for another card too…" : "Waits for another card… (optional)"} empty="No other open cards" options={possible.map((c) => ({ value: c.id, label: `#${c.id} ${c.title}` }))} onChange={(id) => setAfter([...after, id])} />}
    {after.length > 0 && <div class="board-assets">{after.map((id) => <div class="board-asset" key={id}><span class="board-chip"><Icon name="history" size={14} /><span class="truncate">After #{id} {cards.find((c) => c.id === id)?.title}</span></span><IconButton icon="x" label={`Do not wait for #${id}`} disabled={busy} onClick={() => setAfter(after.filter((x) => x !== id))} /></div>)}</div>}
    {who !== was.who && who && who !== YOU && state !== "done" && state !== "cancelled" && <span class="faint small">{people.find((p) => p.value === who)?.label} {after.some((id) => cards.find((c) => c.id === id)?.state !== "done") ? "is called when the cards it waits for are finished." : "is told in the channel and starts."}</span>}
    {!!card?.files?.length && <div class="board-assets">{card.files.map((f) => <Asset key={f.id} dev={dev} f={f} onDrop={() => void run(() => onSave({ id: card.id, drop: [f.id] }), false)} />)}</div>}
    {files.length > 0 && <div class="board-assets">{files.map((f, i) => <div class="board-asset" key={i}><span class="board-chip"><Icon name={kindIcon(f.type)} size={14} /><span class="truncate">{f.name}</span><span class="faint">{fmtSize(f.size)}</span></span><IconButton icon="x" label={`Remove ${f.name}`} disabled={busy} onClick={() => setFiles(files.filter((x) => x !== f))} /></div>)}</div>}
    <div class="board-acts">
      <Button type="submit" sm primary disabled={busy || !title.trim()}>{busy ? "One moment…" : card ? "Save" : "Add card"}</Button><Button sm ghost onClick={onClose}>Cancel</Button>
      <IconButton icon="attach" label="Attach screenshots, videos or documents" disabled={busy} onClick={() => picker.current?.click()} />
      <input ref={picker} type="file" multiple hidden onChange={(e) => { const l = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ""; attach(l); }} />
      {card && card.state !== "cancelled" && <Button sm danger disabled={busy} onClick={() => sure ? void run(() => onSave({ id: card.id, remove: true }), true) : setSure(true)}>{sure ? "Really delete" : "Delete"}</Button>}
    </div>
    {children}
  </form>;
}

const nextText = (c: Card) => c.next!.stuck ? "Stuck, needs you" : c.next!.text;
const tone = (c: Card) => c.next!.stuck || c.next!.kind === "changes" ? " warn" : c.next!.kind === "run" || c.next!.who.some((x) => x.id === YOU) ? " accent" : "";

/** The board of a channel: five columns, side by side where there is room (empty ones folded to a strip, crowded ones wider) and swiped where not. Open cards can be dragged or moved on. */
export function BoardSheet({ dev, meta, onClose, onChanged }: { dev: string; meta: ThreadSummary; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<CardDetail>(), [revision, setRevision] = useState<number>(), [editing, setEditing] = useState(false), [worker, setWorker] = useState<{ state: string; note?: string; thread?: string }>();
  const [mine, setMine] = useState<Card[]>(), [open, setOpen] = useState(""), [adding, setAdding] = useState<CardState | "">(""), [over, setOver] = useState("");
  const [filter, setFilter] = useState<BoardFilter>(NO_FILTER), [fold, setFold] = useState<Partial<Record<CardState, boolean>>>({}), [compact, setCompact] = useFlag("board-compact", false), desk = useDesktop();
  const searchBox = useRef<HTMLInputElement>(null), columnsBox = useRef<HTMLDivElement>(null), scrolled = useRef<Partial<Record<CardState, number>>>({});
  const [pages, setPages] = useState<Record<CardState, number>>(newBoardPages);
  useEffect(() => setMine(undefined), [meta.board]); // what the device says wins over what the last change returned
  const cards = mine ?? meta.board ?? [], members = meta.participants ?? [];
  const byId = useMemo(() => new Map(cards.map((c) => [c.id, c] as const)), [cards]);
  const all = useMemo(() => boardColumns(cards, NO_FILTER), [cards]), filtered = useMemo(() => boardColumns(cards, filter), [cards, filter]);
  const narrowed = isFiltered(filter), matchCount = STATES.reduce((n, s) => n + filtered[s].length, 0);
  const pick = (f: Partial<BoardFilter>) => { setFilter((now) => ({ ...now, ...f })); setPages(newBoardPages()); };
  const memberById = useMemo(() => new Map(members.map((p) => [p.id, p] as const)), [members]);
  const selected = byId.get(open);
  const owners = useMemo(() => [{ value: "", label: "Anyone" }, { value: NOBODY, label: "Unassigned" }, ...[...new Map(cards.flatMap((c) => c.who ? [[c.who.id, c.who.id === YOU ? "You" : c.who.name] as const] : []))].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label))], [cards]);
  const boardShown = !selected;
  useLayoutEffect(() => { // back from a card: each column is where it was left
    if (boardShown) columnsBox.current?.querySelectorAll<HTMLElement>("[data-state]").forEach((el) => { el.scrollTop = scrolled.current[el.dataset.state as CardState] ?? 0; });
  }, [boardShown]);
  useEffect(() => { // "/" goes to the search, as in other lists
    if (!boardShown) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]")) return;
      e.preventDefault(); searchBox.current?.focus();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [boardShown]);
  const workerThread = selected?.flow?.active?.thread ?? worker?.thread;
  const call = cardFlow(dev, meta.id);
  const closeCard = () => { setOpen(""); setDetail(undefined); setRevision(undefined); setEditing(false); setWorker(undefined); };
  useEffect(() => {
    if (!open || !meta.channelRules) return;
    let alive = true;
    call({ action: "detail", card: open }).then((r) => { if (alive) setDetail(r); }, (e) => { if (alive) toast(e.message, true); });
    const refresh = () => void call<{ state: string; note?: string; thread?: string }>({ action: "status", card: open }).then((r) => { if (alive) setWorker(r); }, (e) => { if (alive) setWorker({ state: "Unavailable", note: e.message }); });
    if (selected?.flow?.active) refresh();
    const timer = selected?.flow?.active ? window.setInterval(refresh, 4000) : undefined;
    return () => { alive = false; window.clearInterval(timer); };
  }, [dev, meta.id, open, selected?.at, meta.channelRules]);
  const openCard = (id: string) => { closeCard(); setOpen(id); };
  const update = (r: CardDetail) => { setDetail(r); onChanged(); };
  const people = [{ value: "", label: "Nobody yet" }, { value: YOU, label: "You" }, ...members.map((p) => ({ value: p.id, label: p.name }))];
  const put = async (c: Change) => {
    try { setMine((await rpc<{ board: Card[] }>(dev, "channel.card", { thread: meta.id, ...c })).board); onChanged(); return true; }
    catch (e) { toast((e as Error).message, true); onChanged(); return false; }
  };
  const face = (who: { id: string }) => { if (who.id === "github") return <Icon name="github" size={18} />; const p = memberById.get(who.id); return p ? <RefAvatar dev={dev} p={p} size={18} /> : <span class={who.id === YOU ? "board-you" : "board-you gone"} aria-hidden="true">{who.id === YOU ? "Y" : "?"}</span>; };
  const [busyMerge, setBusyMerge] = useState(false), [finishing, setFinishing] = useState(false);
  const merge = () => { setBusyMerge(true); void call<CardDetail & { next?: string }>({ action: "merge", card: open }).then((r) => { if (r.card) update(r); toast(r.card?.flow?.clash ? "It clashes with newer changes: nothing was merged" : r.card?.flow?.pr && r.card.flow.pr.no === r.card.flow.landed ? `Pull request #${r.card.flow.pr.number} is open` : r.card?.flow?.left ? r.card.flow.left.remote ? `Pushed to ${r.card.flow.left.remote}` : "The branch stays, not merged" : "Merged, not pushed"); }, (e) => toast((e as Error).message, true)).finally(() => setBusyMerge(false)); };
  const nudge = () => void call({ action: "nudge", card: open }).then((r) => { update(r); toast("Called"); }, (e) => toast((e as Error).message, true));
  if (finishing) return <FinishSheet dev={dev} meta={meta} onClose={() => setFinishing(false)} onChanged={onChanged} />;
  return <>{!selected && <Sheet title={`#${meta.title} board`} onClose={onClose} large big className="sheet-board">
    <div class="board-shell">
      <div class="board-toolbar">
        <label class="board-search"><Icon name="search" size={16} /><span class="sr-only">Find cards by ID, title, note, assignee, priority or file</span>
          <input ref={searchBox} type="search" aria-label="Find cards by ID, title, note, assignee, priority or file" placeholder={desk ? "Find a card… (press /)" : "Find a card…"} value={filter.query} onInput={(e) => pick({ query: e.currentTarget.value })}
            onKeyDown={(e) => { if (e.key === "Escape" && filter.query) { e.preventDefault(); e.stopPropagation(); pick({ query: "" }); } }} />
        </label>
        <div class="board-filters">
          <Select sm inline label="Assignee" value={filter.who} options={owners} onChange={(who) => pick({ who })} />
          <Select sm inline label="Priority" value={filter.priority} options={[{ value: "", label: "Any priority" }, ...LEVELS.slice(1), { value: NO_PRIORITY, label: "No priority" }]} onChange={(v) => pick({ priority: v as BoardFilter["priority"] })} />
          <Select sm inline label="Sort" value={filter.sort} options={SORTS} onChange={(v) => pick({ sort: v as BoardSort })} />
          <Segmented label="Card size" value={compact ? "compact" : "cards"} options={[["cards", "Cards"], ["compact", "Compact"]]} onChange={(v) => setCompact(v === "compact")} />
          {narrowed && <Button sm ghost icon="x" onClick={() => pick({ query: "", who: "", priority: "" })}>Clear</Button>}
        </div>
        {meta.lead && memberById.get(meta.lead) && <span class="board-lead" title="Coordinates this channel">{face({ id: meta.lead })}<span class="truncate">{memberById.get(meta.lead)!.name} coordinates</span></span>}
        {meta.channelRules && !!meta.channelWorkspaces?.length && <Button sm ghost icon="merge" onClick={() => setFinishing(true)}>When done: {finishName(meta)}</Button>}
        <span class="board-total" aria-live="polite">{narrowed ? `${matchCount} of ${cards.length} cards` : `${cards.length} cards`}</span>
      </div>
      <div ref={columnsBox} class={"board" + (compact ? " compact" : "")}>{STATES.map((s) => {
      const list = filtered[s], visible = list.slice(0, pages[s]), next = quickMoveState(s);
      const folded = desk && adding !== s && (fold[s] ?? !all[s].length);
      return <section key={s} class={`board-col ${s}${over === s ? " over" : ""}${folded ? " folded" : ""}`} style={desk && !folded ? { flexGrow: String(columnShare(all[s].length)) } : undefined} aria-label={CARD_STATES[s]} onDragOver={(e) => { e.preventDefault(); setOver(s); }} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(""); }}
        onDrop={(e) => { e.preventDefault(); setOver(""); const c = cards.find((x) => x.id === e.dataTransfer?.getData("text/plain")); if (c && c.state !== s && c.state !== "cancelled" && s !== "cancelled") void put({ id: c.id, state: s }); }}>
        {folded ? <Button ghost class="board-unfold" aria-expanded={false} aria-label={`Show ${CARD_STATES[s]}, ${list.length} cards`} onClick={() => setFold((now) => ({ ...now, [s]: false }))}><span class="board-count">{list.length}</span><span class="board-fold-name">{CARD_STATES[s]}</span></Button> : <>
        <header><h3>{CARD_STATES[s]}</h3><span class="board-count">{list.length}</span>{desk && <IconButton icon="minus" label={`Fold ${CARD_STATES[s]}`} aria-expanded={true} onClick={() => setFold((now) => ({ ...now, [s]: true }))} />}{s !== "cancelled" && <IconButton icon="plus" label={`Add a card to ${CARD_STATES[s]}`} onClick={() => { setOpen(""); setAdding(s); }} />}</header>
        <div class="board-list" data-state={s}>
          {adding === s && <CardForm key="new" dev={dev} cards={cards} state={s} people={people} onSave={put} onClose={() => setAdding("")} />}
          {!list.length && adding !== s && <p class="board-none">{narrowed ? "No matching cards" : EMPTY[s]}</p>}
          {visible.map((c) => {
            const working = s === "doing" && memberById.get(c.who?.id ?? "")?.status === "working";
            return <div key={c.id} class={"board-card" + (working ? " board-card-working" : "")} draggable={s !== "cancelled"} onDragStart={(e) => e.dataTransfer?.setData("text/plain", c.id)}>
              <button type="button" class="board-open" onClick={() => { columnsBox.current?.querySelectorAll<HTMLElement>("[data-state]").forEach((el) => { scrolled.current[el.dataset.state as CardState] = el.scrollTop; }); setAdding(""); setOpen(c.id); }}>
                <span class="board-id">#{c.id}</span><b class="board-title" title={compact ? c.title : undefined}>{c.title}</b>{c.note && <span class="board-note">{c.note}</span>}
                {c.next && (s !== "todo" || c.next.kind === "wait") && <span class={"board-next" + tone(c)}>{nextText(c)}</span>}
                {(c.priority || c.who || c.flow?.pr || c.flow?.left || !!c.files?.length) && <span class="board-meta">
                  {c.priority && <span class={`board-pri ${c.priority}`}>{PRIORITIES[c.priority]}</span>}
                  {!!c.files?.length && <span class="board-clip" title={c.files.map((f) => f.name).join(", ")}><Icon name="attach" size={12} />{c.files.length}<span class="sr-only"> attached</span></span>}
                  {c.flow?.pr && <span class="board-clip"><Icon name="merge" size={12} />PR #{c.flow.pr.number}</span>}
                  {c.flow?.left && <span class="board-clip" title={c.flow.left.branch}><Icon name="merge" size={12} />{c.flow.left.remote ? `On ${c.flow.left.remote}` : "Branch"}</span>}
                  {c.who && <span class="board-who">{face(c.who)}<span class="truncate">{c.who.id === YOU ? "You" : c.who.name}</span></span>}
                </span>}
              </button>
              {next && <IconButton icon={next === "done" ? "check" : "arrow-right"} label={`Move to ${CARD_STATES[next]}`} onClick={() => void put({ id: c.id, state: next })} />}
            </div>;
          })}
          {visible.length < list.length && <div class="board-more"><span class="faint small">Showing {visible.length} of {list.length}</span><Button sm ghost onClick={() => setPages((now) => ({ ...now, [s]: now[s] + BOARD_BATCH }))}>Show {Math.min(BOARD_BATCH, list.length - visible.length)} more</Button></div>}
        </div></>}
      </section>;
      })}</div>
    </div>
  </Sheet>}
  {selected && revision === undefined && <Sheet title={"#" + selected.id + " · " + selected.title} onClose={closeCard} large scrollable className="sheet-board-detail">
    {editing || !meta.channelRules ? <CardForm key={selected.id} dev={dev} cards={cards} card={selected} state={selected.state} people={people} onSave={put} onClose={() => meta.channelRules ? setEditing(false) : closeCard()} /> :
      <div class="stack">
        <div class="board-acts"><Badge>{CARD_STATES[selected.state]}</Badge>{selected.who ? <span class="board-who first">{face(selected.who)}{selected.who.id === YOU ? "You" : selected.who.name}</span> : <span class="faint small">Unassigned</span>}
          {selected.priority && <span class={`board-pri ${selected.priority}`}>{PRIORITIES[selected.priority]}</span>}
          <Button sm ghost onClick={() => setEditing(true)}>Edit</Button>{selected.flow?.pr && PULL_URL.test(selected.flow.pr.url) && <a class="btn btn-sm" href={selected.flow.pr.url} target="_blank" rel="noreferrer">Pull request #{selected.flow.pr.number}<Icon name="external" size={14} /></a>}{selected.state !== "done" && selected.state !== "cancelled" && <><Button sm disabled={!!selected.flow?.active || !detail} onClick={() => void put({ id: selected.id, state: "done" })}>Mark done</Button><Button sm danger disabled={!!selected.flow?.active || !detail} title={selected.flow?.active ? "Stop the worker and free its workspace first" : undefined} onClick={() => void put({ id: selected.id, state: "cancelled" })}>Cancel card</Button></>}</div>
        {selected.next && <section class={"card-now" + tone(selected)}>
          <div><b>{nextText(selected)}</b>{selected.next.stuck && <p class="small">{selected.next.text}. Reminders did not help.</p>}
            {selected.flow?.active && <p class="small faint">{selected.flow.active.name} · {selected.flow.active.device} · {worker?.state ?? "Checking…"}{workerThread && <> · <a href={href(["c", selected.flow.active.dev, selected.flow.active.ws, workerThread])}>Open worker chat</a></>}</p>}
            {selected.flow?.active && worker?.state !== "running" && worker?.note && <p class="small">{worker.note.slice(0, 300)}</p>}</div>
          {selected.flow?.active ? worker?.state === "running"
              ? <Button sm danger onClick={() => void call<{ state: string; note?: string }>({ action: "stop", card: selected.id }).then(setWorker, (e) => toast(e.message, true))}>Stop worker</Button>
              : <Button sm disabled={!worker} onClick={() => void call({ action: "release", card: selected.id }).then(update, (e) => toast(e.message, true))}>Free workspace</Button>
            : <>{selected.next.kind === "merge" && <Button sm disabled={!detail || busyMerge} onClick={merge}>{busyMerge ? "One moment…" : finishAct(selected.next)}</Button>}{!["approve", "assign", "wait"].includes(selected.next.kind) && !selected.next.who.some((x) => x.id === YOU) && <Button sm primary onClick={nudge}>{selected.next.kind === "review" ? "Ask again" : selected.next.kind === "start" ? "Start now" : selected.next.kind === "merge" ? `Ask ${selected.next.who[0]?.name ?? "again"}` : "Resume work"}</Button>}</>}
        </section>}
        {detail?.card.id === selected.id && <FromGitHub card={detail.card} />}
        {selected.note && <p class="channel-task-note">{selected.note}</p>}
        {!!selected.files?.length && <div class="board-assets">{selected.files.map((f) => <Asset key={f.id} dev={dev} f={f} onDrop={() => void put({ id: selected.id, drop: [f.id] })} />)}</div>}
        <Linked title="Has to be finished first" cards={cards.filter((c) => selected.after?.includes(c.id))} onOpen={openCard} />
        <Linked title="Needed by" cards={cards.filter((c) => c.after?.includes(selected.id))} onOpen={openCard} />
        {detail?.card.flow?.report && <section class="card-report"><h4>{detail.card.flow.report.state === "error" ? "The last worker failed" : detail.card.flow.report.state === "stopped" ? "The last worker was stopped" : "The last worker's report"} <span class="faint">{ago(detail.card.flow.report.at)}</span></h4><div class="round-text"><Markdown text={detail.card.flow.report.text} /></div></section>}
        {detail?.card.id === selected.id && <Rounds detail={detail} call={call} face={face} onOpen={setRevision} onChange={update} />}
        <History dev={dev} thread={meta.id} card={selected} face={face} />
      </div>}
  </Sheet>}
  {detail && revision !== undefined && <ChannelReview key={revision} detail={detail} revision={revision} call={call} face={face} onPick={setRevision} workspaces={meta.channelWorkspaces ?? []} onChange={update} onClose={() => setRevision(undefined)} />}
  </>;
}
