import { useEffect, useRef, useState } from "preact/hooks";
import type { ThreadTree, TreeNode } from "../../shared/agentchat.ts";
import { ago, rpc, toast, useLoad } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Menu } from "../menu.tsx";
import { RefAvatar } from "../persona.tsx";
import { Button, Empty, ErrorBox, IconButton, Select, Sheet, Spinner } from "../ui.tsx";
import { isNew, markSeen, seenAt, useUnread } from "../unread.ts";
import { SHOWS, countShows, everyone, lastAt, rowsOf, type Show } from "./threadfilter.ts";
import { readThreadControls, THREAD_SORTS, writeThreadControls, type ThreadControls } from "./threadprefs.ts";

const plain = (title: string) => title.replace(/^↳\s*/, "").replace(/[`*]+/g, "") || "Side thread";
const stateOf = (n: TreeNode) => n.waiting ? "ask" : n.running ? "run" : n.last === "error" ? "err" : n.resolved ? "done" : "idle";
const SAYS = { ask: "needs your answer", run: "working…", err: "ended with an error", done: "resolved", idle: "" };
export type ThreadAct = "read" | "rename" | "resolve" | "reopen" | "stop" | "delete";
/** The whole family of a conversation, with what its agents shared: filtered, ordered, searched and tidied up. Picking a row goes there; picking a match goes to that reply. */
export function ThreadMapView({ dev, tree, current, controls, onControls, onPick, onUnshare, onAct }: {
  dev: string; tree: ThreadTree; current: string; controls: ThreadControls; onControls: (patch: Partial<ThreadControls>) => void; onPick: (id: string, reply?: number) => void; onUnshare: (note: string) => void;
  onAct: (act: ThreadAct, nodes: TreeNode[]) => Promise<void>;
}) {
  const list = useRef<HTMLUListElement>(null), since = useUnread();
  const { q, show, who, sort } = controls;
  const [closed, setClosed] = useState(new Set<string>());
  const [picked, setPicked] = useState<Set<string> | null>(null), [busy, setBusy] = useState(false); // a set: choosing several
  const nameOf = (id: string) => { const n = tree.nodes.find((x) => x.id === id); return n ? plain(n.title) : "a deleted thread"; };
  const floor = seenAt(tree.root), fresh = (n: TreeNode) => n.id !== current && isNew(n, since, seenAt, n.depth ? floor : 0);
  const searching = !!q.trim(), counts = countShows(tree.nodes, fresh), people = everyone(tree.nodes);
  const rows = rowsOf(tree.nodes, { show, who, sort, searching, closed }, fresh), asked = rows.filter((r) => !r.way), first = asked[0]?.n;
  const shows = (Object.keys(SHOWS) as Show[]).filter((s) => s === "all" || s === show || counts[s] > 0 && (s !== "open" || counts.done > 0));
  const choosable = asked.map((r) => r.n).filter((n) => n.depth), chosen = picked ? tree.nodes.filter((n) => picked.has(n.id)) : [];
  const flip = (set: Set<string>, id: string) => { const next = new Set(set); if (!next.delete(id)) next.add(id); return next; };
  const many = (act: ThreadAct) => { setBusy(true); void onAct(act, chosen).finally(() => { setBusy(false); setPicked(null); }); };
  const keys = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" || (e.target as HTMLElement).closest(".sel-box, .menu, .select")) return;
    const all = [...(list.current?.querySelectorAll<HTMLElement>(".tmap-row, .tmap-hit") ?? [])], i = all.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    all[Math.max(0, Math.min(all.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };
  return (
    <div class="tmap" onKeyDown={keys}>
      <div class="tmap-tools">
        <div class="thread-search"><Icon name="search" size={14} /><input type="search" value={q} maxLength={100} placeholder="Search messages, titles and agents" aria-label="Search these threads"
          onInput={(e) => onControls({ q: e.currentTarget.value })} onKeyDown={(e) => { if (e.key === "Enter" && first && !picked) onPick(first.id, first.hits?.[0]?.reply); }} /></div>
        <div class="tmap-shows" role="group" aria-label="Which threads">
          {shows.map((s) => <button type="button" key={s} class={"tmap-show is-" + s} aria-pressed={show === s} onClick={() => onControls({ show: s })}>{SHOWS[s]}<b>{counts[s]}</b></button>)}
        </div>
        <div class="tmap-by">
          {people.length > 1 && <Select sm inline label="Whose threads" value={who} onChange={(v) => onControls({ who: v })} options={[{ value: "", label: "Any agent" }, ...people.map((p) => ({ value: p.id, label: p.name }))]} />}
          <Select sm inline label="Order" value={sort} options={THREAD_SORTS} onChange={(v) => onControls({ sort: v as ThreadControls["sort"] })} />
          {tree.nodes.length > 1 && <Button sm ghost onClick={() => setPicked(picked ? null : new Set())}>{picked ? "Cancel" : "Select"}</Button>}
        </div>
      </div>
      {!rows.length && <Empty icon="thread" title={searching ? `Nothing matches “${q}”` : "No threads like that"}>{(show !== "all" || who) && <Button sm onClick={() => onControls({ show: "all", who: "" })}>Show all threads</Button>}</Empty>}
      <ul class="tmap-list" ref={list}>
        {rows.map(({ n, way, folded, up }) => {
          const s = stateOf(n), news = fresh(n), title = plain(n.title), flat = sort !== "tree", choosing = !!picked && n.depth > 0;
          return (
            <li key={n.id} style={{ "--d": flat ? 0 : Math.min(n.depth, 8) }} class={n.depth && !flat ? "tmap-in" : ""}>
              <div class={"tmap-line" + (n.id === current ? " sel" : "") + (n.resolved ? " put-away" : "") + (way ? " on-way" : "") + (news ? " is-new" : "")}>
                <button type="button" class="tmap-row" aria-current={n.id === current ? "true" : undefined} aria-pressed={choosing ? picked!.has(n.id) : undefined} disabled={!!picked && !choosing}
                  onClick={() => { if (choosing) setPicked(flip(picked!, n.id)); else onPick(n.id); }}>
                  {choosing ? <i class={"tmap-check" + (picked!.has(n.id) ? " on" : "")} aria-hidden="true">{picked!.has(n.id) && <Icon name="check" size={11} />}</i> : <i class={"tmap-dot is-" + s} aria-hidden="true" />}
                  <span class="tmap-main">
                    <span class="tmap-top"><span class="tmap-title truncate" title={title}>{title}</span>{news && <span class="tmap-new">new</span>}{n.id === current && <span class="tmap-here">here</span>}<span class="tmap-when">{ago(lastAt(n))}</span></span>
                    <span class="tmap-meta">
                      {!!n.people?.length && <span class="tmap-people" title={n.people.map((p) => p.name).join(", ")}>{n.people.slice(0, 4).map((p) => <RefAvatar key={p.id} dev={dev} p={p} size={16} />)}{n.people.length > 4 && <span>+{n.people.length - 4}</span>}</span>}
                      <span class="tmap-sub truncate">{[SAYS[s] && <b class={"say-" + s}>{SAYS[s]}</b>, `${n.turns} ${n.turns === 1 ? "reply" : "replies"}`, !n.depth ? "main conversation" : flat && n.parent && n.parent !== tree.root ? `in “${nameOf(n.parent)}”` : `from reply ${n.n}`].filter(Boolean).map((x, i) => <>{i > 0 && " · "}{x}</>)}</span>
                    </span>
                    {!searching && !way && n.preview && <span class="tmap-sub tmap-says faint">{n.preview}</span>}
                  </span>
                </button>
                {up && !searching && !flat && <button type="button" class="tmap-fold" aria-expanded={!closed.has(n.id)} aria-label={`${closed.has(n.id) ? "Show" : "Hide"} the threads in “${title}”`} onClick={() => setClosed(flip(closed, n.id))}>{!!folded && folded}<Icon name={closed.has(n.id) ? "chevron-right" : "chevron-down"} size={14} /></button>}
                {n.depth > 0 && !picked && <Menu class="tmap-menu" label={`Options for ${title}`} title={title} items={[
                  news && { icon: "eye", label: "Mark as read", onClick: () => void onAct("read", [n]) },
                  { icon: "pencil", label: "Rename", onClick: () => void onAct("rename", [n]) },
                  n.running ? { icon: "stop", label: "Stop", onClick: () => void onAct("stop", [n]) }
                    : { icon: n.resolved ? "undo" : "check", label: n.resolved ? "Reopen" : "Resolve", onClick: () => void onAct(n.resolved ? "reopen" : "resolve", [n]) },
                  { icon: "trash", label: "Delete", danger: true, onClick: () => void onAct("delete", [n]) },
                ]} />}
              </div>
              {searching && !picked && n.hits?.map((h) => <button type="button" key={h.reply} class="tmap-hit" onClick={() => onPick(n.id, h.reply)}><b>Reply {h.reply}</b><span class="truncate">{h.text}</span></button>)}
            </li>
          );
        })}
      </ul>
      {tree.notes.length > 0 && !searching && !picked && <section class="cp-sec">
        <div class="cp-head"><h3>Shared notes</h3><span class="cp-hint">what the agents here told each other</span></div>
        <ul class="tmap-notes">{tree.notes.map((x) => (
          <li key={x.id}>
            <details><summary><span class="truncate">{x.title}</span><span class="tmap-when">{ago(x.at)}</span></summary>
              <p class="tmap-note">{x.text}</p>
              <span class="tmap-sub">{x.by ? `By ${x.by.name}, in` : "From"} “{nameOf(x.from)}”</span></details>
            <IconButton icon="x" label={`Remove the note “${x.title}”`} onClick={() => onUnshare(x.id)} />
          </li>
        ))}</ul>
      </section>}
      {picked && <div class="tmap-bar">
        <Button sm ghost disabled={busy || !choosable.length} onClick={() => setPicked(new Set(choosable.every((n) => picked.has(n.id)) ? [] : choosable.map((n) => n.id)))}>{chosen.length ? `${chosen.length} selected` : `Select all ${choosable.length}`}</Button>
        <span class="grow" />
        <Button sm disabled={busy || !chosen.some(fresh)} onClick={() => many("read")}>Mark read</Button>
        {chosen.length > 0 && chosen.every((n) => n.resolved) ? <Button sm primary disabled={busy} onClick={() => many("reopen")}>Reopen</Button>
          : <Button sm primary disabled={busy || !chosen.length} onClick={() => many("resolve")}>Resolve</Button>}
      </div>}
    </div>
  );
}

export function ThreadMap({ devId, threadId, current, onPick, onClose, onChanged }: { devId: string; threadId: string; current: string; onPick: (id: string, reply?: number) => void; onClose: () => void; onChanged: () => void }) {
  const [controls, setControls] = useState<ThreadControls | null>(null), [asked, setAsked] = useState("");
  const { data, error, reload } = useLoad(() => rpc<ThreadTree>(devId, "chat.tree", { thread: threadId, ...(asked ? { q: asked } : {}) }), [devId, threadId, asked], 5000,
    (e) => e.t === "changed" && e.dev === devId && e.ev === "chat");
  const q = controls?.q ?? "";
  useEffect(() => {
    if (!data) return;
    const people = everyone(data.nodes);
    setControls((current) => current ?? readThreadControls(people.length > 1 ? people.map((p) => p.id) : []));
  }, [data]);
  const changeControls = (patch: Partial<ThreadControls>) => {
    if (!controls) return;
    const next = { ...controls, ...patch, ...(patch.q !== undefined ? { q: patch.q.slice(0, 100) } : {}) };
    setControls(next);
    writeThreadControls(next);
  };
  useEffect(() => { const t = setTimeout(() => setAsked(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const unshare = (note: string) => { rpc(devId, "chat.unshare", { thread: threadId, note }).then(reload, (e) => toast((e as Error).message, true)); };
  const act = async (what: ThreadAct, nodes: TreeNode[]) => {
    if (what === "read") { for (const n of nodes) if (!n.running) markSeen(n.id, lastAt(n)); return; }
    const one = nodes[0]!, call = (method: string, more = {}) => (n: TreeNode) => rpc(devId, method, { thread: n.id, ...more });
    let run = call("chat.stop"), todo = nodes;
    if (what === "rename") {
      const title = prompt("Name this thread", plain(one.title))?.trim(); if (!title || title === plain(one.title)) return;
      run = call("chat.rename", { title: title.slice(0, 80) });
    } else if (what === "delete") {
      if (!confirm(`Delete “${plain(one.title)}”${data?.nodes.some((n) => n.parent === one.id) ? " and the threads inside it" : ""}? It is removed from the device and cannot be recovered.`)) return;
      run = call("chat.delete");
    } else if (what !== "stop") { run = call("chat.resolve", { resolved: what === "resolve" }); todo = nodes.filter((n) => !!n.resolved !== (what === "resolve")); }
    const failed: string[] = [];
    for (const n of todo) await run(n).catch((e) => failed.push((e as Error).message));
    if (failed.length) toast(todo.length === 1 ? failed[0]! : `${failed.length} of ${todo.length} not changed: ${failed[0]}`, true);
    reload(); onChanged();
  };
  return (
    <Sheet title="Threads" big scrollable onClose={onClose}>
      {error && !data ? <ErrorBox msg={error} retry={reload} /> : !data ? <Spinner /> : !data.nodes.length ? <Empty icon="thread" title="No threads" /> : !controls ? <Spinner /> :
        <ThreadMapView dev={devId} tree={data} current={current} controls={controls} onControls={changeControls} onPick={onPick} onUnshare={unshare} onAct={act} />}
    </Sheet>
  );
}
