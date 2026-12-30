import { useEffect, useRef, useState } from "preact/hooks";
import type { ThreadTree, TreeNode } from "../../shared/agentchat.ts";
import { ago, rpc, toast, useLoad } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Empty, ErrorBox, IconButton, Sheet, Spinner } from "../ui.tsx";

const plain = (title: string) => title.replace(/^↳\s*/, "") || "Side thread";
const stateOf = (n: TreeNode) => n.waiting ? "ask" : n.running ? "run" : n.last === "error" ? "err" : n.resolved ? "done" : "idle";
const SAYS = { ask: "needs your answer", run: "working…", err: "ended with an error", done: "resolved", idle: "" };

/** The whole family of a conversation as a tree, with what its agents shared. Picking a row goes there; picking a match goes to that reply. */
export function ThreadMapView({ tree, current, q, onQ, onPick, onUnshare }: {
  tree: ThreadTree; current: string; q: string; onQ: (q: string) => void; onPick: (id: string, reply?: number) => void; onUnshare: (note: string) => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  const nameOf = (id: string) => { const n = tree.nodes.find((x) => x.id === id); return n ? plain(n.title) : "a deleted thread"; };
  // while searching: the matches, and the threads leading to them
  const shown = new Set<string>();
  if (q.trim()) for (const n of tree.nodes) if (n.match) for (let at: TreeNode | undefined = n; at && !shown.has(at.id); at = tree.nodes.find((x) => x.id === at!.parent)) shown.add(at.id);
  const nodes = q.trim() ? tree.nodes.filter((n) => shown.has(n.id)) : tree.nodes;
  const keys = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const all = [...(list.current?.querySelectorAll<HTMLElement>("button") ?? [])], i = all.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    all[Math.max(0, Math.min(all.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };
  const first = nodes.find((n) => n.match);
  return (
    <div class="tmap" onKeyDown={keys}>
      <div class="thread-search"><Icon name="search" size={14} /><input type="search" value={q} maxLength={100} placeholder="Search every message in these threads" aria-label="Search these threads"
        onInput={(e) => onQ(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === "Enter" && first) onPick(first.id, first.hits?.[0]?.reply); }} /></div>
      {!nodes.length && <p class="faint small center">Nothing matches “{q}”.</p>}
      <ul class="tmap-list" ref={list}>
        {nodes.map((n) => {
          const s = stateOf(n);
          return (
            <li key={n.id} style={{ "--d": Math.min(n.depth, 8) }} class={n.depth ? "tmap-in" : ""}>
              <button type="button" class={"tmap-row" + (n.id === current ? " sel" : "") + (n.resolved ? " put-away" : "")} aria-current={n.id === current ? "true" : undefined} onClick={() => onPick(n.id)}>
                <i class={"tmap-dot is-" + s} aria-hidden="true" />
                <span class="tmap-main">
                  <span class="tmap-top"><span class="tmap-title truncate">{plain(n.title)}</span>{n.id === current && <span class="tmap-here">here</span>}<span class="tmap-when">{ago(n.updatedAt)}</span></span>
                  <span class="tmap-sub truncate">{[n.depth ? `from reply ${n.n}` : "main conversation", `${n.turns} ${n.turns === 1 ? "reply" : "replies"}`, SAYS[s]].filter(Boolean).join(" · ")}</span>
                  {!q.trim() && n.preview && <span class="tmap-sub faint truncate">{n.preview}</span>}
                </span>
              </button>
              {q.trim() && n.hits?.map((h) => <button type="button" key={h.reply} class="tmap-hit" onClick={() => onPick(n.id, h.reply)}><b>Reply {h.reply}</b><span class="truncate">{h.text}</span></button>)}
            </li>
          );
        })}
      </ul>
      {tree.notes.length > 0 && !q.trim() && <section class="cp-sec">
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
    </div>
  );
}

export function ThreadMap({ devId, threadId, current, onPick, onClose }: { devId: string; threadId: string; current: string; onPick: (id: string, reply?: number) => void; onClose: () => void }) {
  const [q, setQ] = useState(""), [asked, setAsked] = useState("");
  useEffect(() => { const t = setTimeout(() => setAsked(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const { data, error, reload } = useLoad(() => rpc<ThreadTree>(devId, "chat.tree", { thread: threadId, ...(asked ? { q: asked } : {}) }), [devId, threadId, asked], 5000,
    (e) => e.t === "changed" && e.dev === devId && e.ev === "chat");
  const unshare = (note: string) => { rpc(devId, "chat.unshare", { thread: threadId, note }).then(reload, (e) => toast((e as Error).message, true)); };
  return (
    <Sheet title="Threads" large scrollable onClose={onClose}>
      {error && !data ? <ErrorBox msg={error} retry={reload} /> : !data ? <Spinner /> : !data.nodes.length ? <Empty icon="thread" title="No threads" /> :
        <ThreadMapView tree={data} current={current} q={q} onQ={setQ} onPick={onPick} onUnshare={unshare} />}
    </Sheet>
  );
}
