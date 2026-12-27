import { useEffect, useMemo, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import type { ComponentChildren } from "preact";
import { rpc, toast } from "./api.ts";
import { type Directory, useDirectory, workspaceName } from "./calendar/directory.tsx";
import { ThreadMark } from "./chat/threadlist.tsx";
import { NewChat, ThreadPane } from "./chat/pane.tsx";
import { forgetConversation, useFreshThreads } from "./chat/thread.tsx";
import { useAgentChoice } from "./chat/picker.tsx";
import { RESOLVED, asking, busy, groupThreads, shortWhen } from "./chat/threads.ts";
import { Icon } from "./icons.tsx";
import { LocalMenu } from "./local.tsx";
import type { Persona } from "../shared/persona.ts";
import { DeskChat, type DeskOn, SessionOptions, stateOf, useDesks } from "./agents.tsx";
import { Avatar, ProfileSheet, useAgentDirectory } from "./persona.tsx";
import { Notifications, useInboxCount } from "./inbox.tsx";
import { useLiveEvents } from "./live.ts";
import { chatIsNew, isNew, useUnread } from "./unread.ts";
import { readCachedChats, writeCachedChats } from "./chats-cache.ts";
import { useFlag, usePageTitle } from "./prefs.ts";
import { type Route, go, href } from "./router.ts";
import { BarHeader, Button, Card, Empty, IconButton, Segmented, Select, Spinner } from "./ui.tsx";

type Row = ThreadSummary & { dev: string; cached?: boolean; /** A direct message with an agent. */ dm?: { desk: DeskOn; p: Persona } };
const isBusy = (d: DeskOn) => d.state === "working" || d.state === "helper";
const PAGE = 25;
const STATUS = [["", "Any status"], ["active", "Working"], ["waiting", "Needs you"], ["resolved", RESOLVED]] as const;

/**
 * Every conversation on every device, newest first. Encrypted browser-local summaries paint while devices are offline or loading; each
 * successful device answer replaces its saved list and refreshes the local copy.
 */
function useAllChats(dir: Directory) {
  const [saved, setSaved] = useState<(ThreadSummary & { dev: string })[] | null>(null);
  const [live, setLive] = useState<Record<string, ThreadSummary[] | null>>({}); // null: the device did not answer
  const [pending, setPending] = useState(true);
  const allDeviceKey = dir.devices.map((d) => d.id).sort().join(",");
  useEffect(() => {
    if (dir.loading) return;
    let alive = true;
    setSaved(null);
    void Promise.all(dir.devices.map(async (d) => ({ dev: d.id, items: await readCachedChats(d.id) })))
      .then((lists) => { if (alive) setSaved(lists.flatMap(({ dev, items }) => (items ?? []).map((t) => ({ ...t, dev })))); });
    return () => { alive = false; };
  }, [allDeviceKey, dir.loading]);
  const key = dir.devices.filter((d) => d.online).map((d) => d.id).join(",");
  useEffect(() => {
    if (dir.loading) return;
    let alive = true;
    const run = async () => {
      const ids = key.split(",").filter(Boolean);
      await Promise.all(ids.map((id) => rpc<ThreadSummary[]>(id, "chat.threads").then((l) => {
        if (alive) { setLive((p) => ({ ...p, [id]: l })); void writeCachedChats(id, l); }
      }, () => { if (alive) setLive((p) => ({ ...p, [id]: null })); })));
      if (alive) setPending(false);
    };
    void run();
    const t = setInterval(() => { if (!document.hidden) void run(); }, 10_000);
    return () => { alive = false; clearInterval(t); };
  }, [key, dir.loading]);
  useLiveEvents((e) => {
    if (e.t !== "changed" || e.ev !== "chat" || !key.split(",").includes(e.dev)) return;
    void rpc<ThreadSummary[]>(e.dev, "chat.threads")
      .then((items) => { setLive((p) => ({ ...p, [e.dev]: items })); void writeCachedChats(e.dev, items); }, () => setLive((p) => ({ ...p, [e.dev]: null })));
  }, [key]);
  const known = new Set(dir.devices.map((d) => d.id)), answered = new Set(Object.entries(live).filter(([, l]) => l).map(([id]) => id));
  const rows: Row[] = [];
  const online = new Set(dir.devices.filter((d) => d.online).map((d) => d.id));
  for (const id of answered) if (known.has(id)) for (const t of live[id]!) rows.push({ ...t, dev: id, ...(!online.has(id) ? { cached: true } : {}) });
  let stale = 0;
  for (const t of saved ?? []) if (!answered.has(t.dev) && (dir.loading || known.has(t.dev))) { rows.push({ ...t, running: false, waiting: false, cached: true }); stale++; }
  // The open conversation's own, newer answer wins over the list's (which may be a saved copy when its device did not answer the list).
  const freshOf = useFreshThreads();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!, f = freshOf(r.dev, r.id);
    if (f && (r.cached || f.updatedAt >= r.updatedAt)) rows[i] = { ...r, ...f, dev: r.dev, resolved: f.resolved, autoContinue: f.autoContinue, limitWait: f.limitWait, ...(r.threads && !f.threads ? { threads: r.threads } : {}), cached: false };
  }
  const failed = dir.devices.filter((d) => live[d.id] === null && d.online).map((d) => d.name);
  return { rows, failed, stale, ready: saved !== null || answered.size > 0, settled: !pending && !dir.loading && saved !== null };
}

/**
 * Chats (#/): every conversation on every device and with every agent, in one window. The list is on the left; the open conversation, or a
 * new chat, on the right (on a phone, one at a time). It uses the same conversation view as a workspace's Agent tab; that tab stays where
 * it was, for when you go to a workspace yourself. Direct messages with agents are in the same list; notifications share the sidebar.
 */
export function ChatsPage({ route }: { route: Route }) {
  usePageTitle("Chats");
  const dir = useDirectory();
  const unread = useInboxCount();
  const [side, setSide] = useFlag("chat-side", true);
  const [a, dev = "", ws = "", thread = ""] = route.parts;
  const open = a === "c" && !!dev && !!ws && !!thread;
  const fresh = route.q.get("new") === "1" || a === "new";
  const notes = route.q.get("view") === "notifications" || a === "inbox";
  const dm = route.q.get("dm");
  const people = useAgentDirectory(dir);
  const sessions = useDesks(people.able, dm ? 4000 : 10_000);
  const all = useAllChats(dir), since = useUnread();
  const loading = people.loading || !sessions.ready;
  const contacts = people.settings?.enabled ? sessions.desks.flatMap((desk) => {
    const p = people.everyone.find((x) => x.id === desk.id);
    return p ? [{ desk, p, status: stateOf(desk), device: people.nameOf(desk.dev), at: desk.updatedAt ?? desk.startedAt }] : [];
  }).sort((a, b) => b.at - a.at || a.p.name.localeCompare(b.p.name)) : [];
  // A direct message with an agent is a conversation like any other. It counts as working only while it answers there, not when it is busy in another chat.
  const talks: Row[] = contacts.map(({ desk, p, at }) => ({ id: desk.thread, dev: desk.dev, ws: "", agent: desk.agent, title: p.name, createdAt: desk.startedAt, updatedAt: at, turns: desk.turns, running: isBusy(desk) && !desk.now, ...(desk.preview ? { preview: desk.preview } : {}), dm: { desk, p } }));
  const rows = [...all.rows.filter((t) => !t.branch), ...talks]; // side threads live inside their conversation
  const newChat = (t: Row) => t.dm ? newDm(t.dm.desk, t.updatedAt) : !t.branch && !t.resolved && !(open && t.id === thread) && chatIsNew(t, since);
  const newDm = (d: DeskOn, at: number) => d.thread !== dm && isNew({ id: d.thread, updatedAt: at, turns: d.turns, running: isBusy(d) && !d.now }, since);
  const selected = contacts.find(({ desk }) => desk.thread === dm);
  const [profile, setProfile] = useState("");
  // Only the list changes: the open conversation (and its side thread, or a new chat you are writing) stays where it is.
  const showList = (v: string) => go(a === "inbox" ? [] : route.parts, { ...Object.fromEntries(route.q), view: v === "chats" ? undefined : v });
  const goChat = (t: { dev: string; ws: string; id: string }) => go(["c", t.dev, t.ws, t.id]);
  const sideToggle = <IconButton icon="sidebar" class="side-toggle" label={side ? "Hide chats" : "Show chats"} aria-pressed={side} onClick={() => setSide(!side)} />;
  const agents = dir.agents(dev);
  const remove = async (t: ThreadSummary) => {
    if (!confirm(`Delete “${t.title}”? The conversation is removed from its device and cannot be recovered.`)) return;
    try { await rpc(dev, "chat.delete", { thread: t.id }); forgetConversation(dev, t.id); go([]); } catch (e) { toast((e as Error).message, true); }
  };
  const rename = async (t: ThreadSummary) => {
    const title = prompt("Rename this conversation", t.title)?.trim();
    if (!title || title === t.title) return;
    try { await rpc(dev, "chat.rename", { thread: t.id, title: title.slice(0, 80) }); } catch (e) { toast((e as Error).message, true); }
  };
  return (
    <div class={"chatsplit"}>
      <div class={"agentview" + (open || fresh || dm ? " has-main" : "") + (side ? "" : " no-side")}>
        <aside class="agent-side" aria-label="Chats">
          <div class="chats-tabs"><Segmented value={notes ? "notifications" : "chats"} label="Conversation lists" onChange={showList}
            options={[["chats", "Chats", rows.filter(newChat).length], ["notifications", "Notifications", unread]]} /></div>
          <div class="agent-side-list">{notes ? <Notifications /> : <AllChats dir={dir} all={all} rows={rows} isNew={newChat} current={open ? thread : dm ?? ""} fresh={fresh} />}</div>
        </aside>
        <section class="agent-main">
          {dm ? <>
            <BarHeader class="chat-head bare">
              <IconButton icon="chevron-left" label="Back to chats" class="chat-back" onClick={() => go([])} />{sideToggle}
              {selected ? <>
                <Avatar p={selected.p} svg={selected.p.avatar} size={30} />
                <div class="grow truncate"><strong>{selected.p.name}</strong><div class="small faint truncate">{selected.status.text} · {selected.device}</div></div>
                <Button sm onClick={() => setProfile(selected.p.id)}>Profile</Button>
                <Button sm onClick={() => go(["personalities", selected.p.id])}>Agent page</Button>
                <SessionOptions key={selected.desk.thread} p={selected.p} desk={selected.desk}
                  devices={people.able.map((id) => ({ id, name: people.nameOf(id) }))} nameOf={people.nameOf}
                  onChange={() => { sessions.reload(); people.reload(); }}
                  onNavigate={(thread) => go([], { dm: thread })} />
              </> : <strong>Direct messages</strong>}
            </BarHeader>
            {selected && profile === selected.p.id && <ProfileSheet p={selected.p} dir={people} onClose={() => setProfile("")} onDeleted={() => { setProfile(""); go([]); }} />}
            {selected ? <DeskChat key={dm} desk={selected.desk} p={selected.p} onChange={sessions.reload} /> :
              loading ? <Spinner /> : <Empty icon="message" title="Agent unavailable">Check the device connection or <a href={href(["personalities"])}>open Agents</a>.</Empty>}
          </> : open
            ? (agents.length || !dir.loading
              ? <ThreadPane key={dev + thread} devId={dev} wsId={ws} base={[]} threadId={thread} installed={agents} sideToggle={sideToggle} onChanged={() => {}} onDelete={remove} onRename={rename} />
              : <Spinner />)
            : <NewChatPane dir={dir} sideToggle={sideToggle} onOpen={goChat} />}
        </section>
      </div>
    </div>
  );
}

function AllChats({ dir, all, rows, isNew, current, fresh }: { dir: Directory; all: ReturnType<typeof useAllChats>; rows: Row[]; isNew: (t: Row) => boolean; current: string; fresh: boolean }) {
  const [q, setQ] = useState(""), [showFilters, setShowFilters] = useState(false), [device, setDevice] = useState(""), [kind, setKind] = useState(""), [agent, setAgent] = useState(""), [status, setStatus] = useState(""), [shown, setShown] = useState(PAGE);
  const manyDevices = useMemo(() => new Set(rows.map((r) => r.dev)).size > 1, [rows]); // with one, its name says nothing
  const agentsSeen = useMemo(() => [...new Set(rows.filter((r) => !r.dm).map((r) => r.agent))].sort(), [rows]);
  const filtered = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((t) => {
      if (device && t.dev !== device) return false;
      if (kind && (kind === "dms") !== !!t.dm) return false;
      if (agent && (t.dm || t.agent !== agent)) return false;
      if (status === "active" && !busy(t)) return false;
      if (status === "waiting" && !asking(t)) return false;
      if (status === "resolved" ? !t.resolved : t.resolved && !q) return false; // put away: under its own filter, or found by searching
      const text = `${t.title} ${t.preview ?? ""} ${t.dm ? dir.devices.find((d) => d.id === t.dev)?.name ?? "" : workspaceName(dir, { dev: t.dev, ws: t.ws }) ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [rows, q, device, kind, agent, status, dir.devices.length]);
  const picked = !!(device || kind || agent || status), filtering = !!q || picked;
  const resolved = rows.filter((t) => t.resolved).length;
  const sorted = [...filtered].sort((a, b) => Number(!!a.resolved) - Number(!!b.resolved) || Number(asking(b)) - Number(asking(a)) || b.updatedAt - a.updatedAt).slice(0, shown);
  const reset = <T,>(set: (v: T) => void) => (v: T) => { set(v); setShown(PAGE); };
  if (!all.ready) return <Spinner />;
  if (!rows.length && !all.failed.length) return !all.settled ? <Spinner /> : (
    <Card><Empty icon="message" title="No chats yet"><p class="small">Start one with any agent on any of your devices; it stays here so you can come back to it.</p><Button primary icon="plus" onClick={() => go([], { new: "1" })}>New chat</Button></Empty></Card>
  );
  return (
    <div class="stack">
      <div class="chats-bar">
        <div class="thread-search grow"><Icon name="search" size={14} /><input type="search" value={q} placeholder="Search chats" aria-label="Search chats" onInput={(e) => reset(setQ)(e.currentTarget.value)} /></div>
        <IconButton icon="filter" label="Filters" class={picked ? "on" : undefined} aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)} />
        <IconButton icon="plus" label="New chat" class="chats-new" aria-pressed={fresh} onClick={() => go([], { new: "1" })} />
      </div>
      {(showFilters || picked) && <div class="chats-filters">
        <Select sm label="Device" value={device} onChange={reset(setDevice)} options={[{ value: "", label: "All devices" }, ...dir.devices.map((d) => ({ value: d.id, label: d.name, hint: d.online ? undefined : "offline" }))]} />
        <Select sm label="Kind" value={kind} onChange={reset(setKind)} options={[{ value: "", label: "Chats and DMs" }, { value: "chats", label: "Chats only" }, { value: "dms", label: "DMs only" }]} />
        <Select sm label="Agent" value={agent} onChange={reset(setAgent)} options={[{ value: "", label: "All agents" }, ...agentsSeen.map((a) => ({ value: a, label: AGENT_LABEL[a] ?? a }))]} />
        <Select sm label="Status" value={status} onChange={reset(setStatus)} options={STATUS.map(([value, label]) => ({ value, label }))} />
        {picked && <Button sm ghost onClick={() => { setDevice(""); setKind(""); setAgent(""); setStatus(""); setShown(PAGE); setShowFilters(false); }}>Clear</Button>}
      </div>}
      {all.failed.length > 0 && <p class="faint xs">Could not reach {all.failed.join(", ")}: its chats are not listed right now.</p>}
      {!filtered.length ? <p class="faint small center">{filtering ? "No chats match." : "No open chats."}</p> : <>
        {groupThreads(sorted).map(([title, list]) => (
          <section key={title}>
            <h2 class="thread-day">{title}</h2>
            <ul class="threads">{list.map((t) => t.dm ? <DmRow key={t.dev + t.id} t={t} dm={t.dm} dir={dir} sel={t.id === current} fresh={isNew(t)} /> : <ChatRow key={t.dev + t.id} t={t} dir={dir} sel={t.id === current} fresh={isNew(t)} devices={manyDevices} />)}</ul>
          </section>
        ))}
        <div class="row chats-more">
          <span class="faint xs">{Math.min(shown, filtered.length)} of {filtered.length}</span>
          {filtered.length > shown && <Button sm onClick={() => setShown(shown + PAGE)}>Show more</Button>}
        </div>
      </>}
      {resolved > 0 && !filtering && <button type="button" class="thread-day thread-fold" onClick={() => reset(setStatus)("resolved")}><Icon name="chevron-right" size={12} />{RESOLVED} ({resolved})</button>}
    </div>
  );
}

const AGENT_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "opencode", antigravity: "Antigravity" };

const NewDot = () => <i class="new-dot" role="img" aria-label="New messages" title="New messages" />;

/** A direct message: the agent's own face instead of a coding agent's mark. */
function DmRow({ t, dm: { desk, p }, dir, sel, fresh }: { t: Row; dm: NonNullable<Row["dm"]>; dir: Directory; sel: boolean; fresh: boolean }) {
  const status = stateOf(desk);
  return (
    <li class={"thread" + (sel ? " sel" : fresh ? " is-new" : "")}>
      <a class="thread-link" href={href([], { dm: t.id })} aria-current={sel ? "true" : undefined}>
        <Avatar p={p} svg={p.avatar} size={32} />
        <span class="thread-main">
          <span class="thread-top"><span class="thread-title truncate">{p.name}</span><time class="thread-when" dateTime={new Date(t.updatedAt).toISOString()}>{shortWhen(t.updatedAt)}</time>{fresh && <NewDot />}</span>
          <span class="thread-sub truncate">{t.preview || "No messages yet"}</span>
          <span class="thread-meta"><Icon name="user" size={12} /><span class="truncate">DM · {dir.devices.find((d) => d.id === t.dev)?.name}</span>{(desk.state !== "idle" || desk.queue.length > 0) && <span class={"truncate " + (status.tone === "ok" ? "live-text" : "warn-text")}>· {status.text}</span>}</span>
        </span>
      </a>
    </li>
  );
}

function ChatRow({ t, dir, sel, fresh, devices }: { t: Row; dir: Directory; sel: boolean; /** Something new in it. */ fresh: boolean; devices: boolean }) {
  const where = [workspaceName(dir, { dev: t.dev, ws: t.ws }), devices && dir.devices.find((d) => d.id === t.dev)?.name, t.cached && "saved locally"].filter(Boolean).join(" · ");
  const threads = t.threads?.filter((k) => k.turns > 0 || k.running).length ?? 0;
  const name = AGENT_LABEL[t.agent] ?? t.agent;
  return (
    <li class={"thread" + (sel ? " sel" : fresh ? " is-new" : "")}>
      <a class="thread-link" href={href(["c", t.dev, t.ws, t.id])} aria-current={sel ? "true" : undefined}>
        <ThreadMark t={t} name={name} />
        <span class="thread-main">
          <span class="thread-top"><span class="thread-title truncate">{t.title}</span><time class="thread-when" dateTime={new Date(t.updatedAt).toISOString()}>{shortWhen(t.updatedAt)}</time>{fresh && <NewDot />}</span>
          <span class="thread-sub truncate">{t.waiting || t.threads?.some((k) => k.waiting) ? <b class="warn-text">{t.waiting ? "Needs your answer" : "A thread needs your answer"}</b> : t.running ? <b class="live-text">Working…</b> : t.threads?.some((k) => k.running) ? <b class="live-text">A thread is working…</b> : t.handedOver ? `Moved to ${t.handedOver.device}` : t.limitWait ? <b class="live-text">{t.limitWait.kind === "busy" ? "Waiting for an agent slot" : "Waiting for usage reset"}</b> : t.last === "error" ? <span class="err-text">Ended with an error</span> : t.preview || name}</span>
          <span class="thread-meta"><Icon name="folder" size={12} /><span class="truncate">{where}</span>{threads > 0 && <span class="thread-count" role="img" title={`${threads} side thread${threads === 1 ? "" : "s"}`} aria-label={`${threads} side thread${threads === 1 ? "" : "s"}`}><Icon name="thread" size={12} />{threads}</span>}</span>
        </span>
      </a>
    </li>
  );
}

/** The right-hand side when no conversation is open: a new chat, as in the workspace's Agent tab, with where it runs chosen at the top. */
function NewChatPane({ dir, sideToggle, onOpen }: { dir: Directory; sideToggle: ComponentChildren; onOpen: (t: { dev: string; ws: string; id: string }) => void }) {
  const [dev, setDev] = useState(""), [ws, setWs] = useState("");
  const usable = dir.devices.filter((d) => d.online && d.protocol >= 19);
  const device = dev && usable.some((d) => d.id === dev) ? dev : usable[0]?.id ?? "";
  const list = dir.ws(device), wsId = list.some((w) => w.id === ws) ? ws : list[0]?.id ?? "";
  const installed = dir.agents(device);
  const choice = useAgentChoice(device, installed);
  // Where the chat runs, in the bar itself: "🖥 device / 📁 workspace", compact, like a path.
  const head = <BarHeader class="chat-head bare newchat-head">
    <IconButton icon="chevron-left" label="Back to chats" class="chat-back" onClick={() => go([])} />{sideToggle}
    <div class="newchat-where" role="group" aria-label="Where the new chat runs">
      <span class="nc-pick"><Icon name="monitor" size={14} /><Select sm inline label="Device" value={device} onChange={(v) => { setDev(v); setWs(""); }} placeholder={dir.loading ? "Loading…" : "Device"} empty="No device online" options={usable.map((d) => ({ value: d.id, label: d.name }))} /></span>
      <span class="nc-sep" aria-hidden="true">/</span>
      <span class="nc-pick"><Icon name="folder" size={14} /><Select sm inline label="Workspace" value={wsId} onChange={setWs} placeholder="Workspace" empty="No workspaces" options={list.map((w) => ({ value: w.id, label: w.name }))} /></span>
    </div>
    {device && wsId && <LocalMenu dev={device} ws={wsId} />}
  </BarHeader>;
  if (!dir.loading && !usable.length) return <div class="chat newchat">{head}<div class="pad"><Empty icon="monitor" title="No device is online">Start a chat once one of your devices is connected.</Empty></div></div>;
  if (!device || !wsId || !installed.length) {
    const name = dir.devices.find((d) => d.id === device)?.name ?? "This device";
    return <div class="chat newchat">{head}{dir.loading || !dir.ready(device)
      ? <Spinner />
      : !list.length
        ? <div class="pad"><Empty icon="folder" title={`${name} has no workspaces`}><p class="small">A chat runs inside a workspace, a folder or repo on the device.</p><Button primary icon="plus" onClick={() => go(["d", device])}>Add a workspace</Button></Empty></div>
        : <div class="pad"><Empty icon="message" title={`No agent is installed on ${name}`}><p class="small">Install Claude Code, Codex or another supported agent on it, then come back.</p></Empty></div>}</div>;
  }
  return <NewChat key={device + wsId} devId={device} wsId={wsId} wsName={list.find((w) => w.id === wsId)?.name} base={["d", device, "w", wsId, "agent", "chat"]} installed={installed} choice={choice} head={head} onSent={() => {}}
    open={(t) => onOpen({ dev: device, ws: wsId, id: t.id })} />;
}
