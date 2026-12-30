import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import type { DeskPlace } from "../shared/desk.ts";
import type { ComponentChildren } from "preact";
import { rpc, toast } from "./api.ts";
import { openNotice } from "./accountkey.ts";
import { type Directory, useDirectory, workspaceName } from "./calendar/directory.tsx";
import { ThreadMark } from "./chat/threadlist.tsx";
import { NewChat, ThreadPane } from "./chat/pane.tsx";
import { forgetConversation, setResolved, takeJump, useFreshThreads, warmThread } from "./chat/thread.tsx";
import { useAgentChoice } from "./chat/picker.tsx";
import { RESOLVED, asking, busy, groupThreads, movedAt, orderThreads, shortWhen } from "./chat/threads.ts";
import { Icon, type IconName } from "./icons.tsx";
import { LocalMenu } from "./local.tsx";
import type { Persona } from "../shared/persona.ts";
import { DeskChat, type DeskOn, SessionOptions, stateOf, useDesks } from "./agents.tsx";
import { Avatar, ProfileSheet, useAgentDirectory } from "./persona.tsx";
import { ChannelMark, NewChannelSheet } from "./channel.tsx";
import { isChannel } from "../shared/channel.ts";
import { Notifications, useInboxCount } from "./inbox.tsx";
import { useLiveEvents } from "./live.ts";
import { chatIsNew, isNew, useUnread } from "./unread.ts";
import { readCachedChats, readCachedSchedule, takeCarriedChats, writeCachedChats, writeCachedSchedule } from "./chats-cache.ts";
import { SideResizer } from "./chat/sideresize.tsx";
import { useFlag, useFocusView, usePageTitle } from "./prefs.ts";
import { type Route, closeLayer, go, href, up } from "./router.ts";
import { touchFirst, useSwipeBack } from "./gestures.ts";
import { BarHeader, Button, Card, Empty, IconButton, Segmented, Select, Sheet, Spinner } from "./ui.tsx";

type Row = ThreadSummary & { dev: string; cached?: boolean; /** A direct message with an agent. */ dm?: { desk: DeskOn; p: Persona } };
const isBusy = (d: DeskOn) => d.state === "working" || d.state === "helper";
const PAGE = 25;
const STATUS = [["", "Any status"], ["new", "New"], ["active", "Working"], ["waiting", "Needs you"], ["resolved", RESOLVED]] as const;

/** Desk records from other devices and watches may only carry the conversation ID. */
function deskLinks(rows: Row[], dir: Directory, dev: string) {
  const byId = new Map<string, Row[]>();
  for (const row of rows) {
    const matches = byId.get(row.id);
    if (matches) matches.push(row);
    else byId.set(row.id, [row]);
  }
  return (place: DeskPlace) => {
    const device = place.device?.toLowerCase();
    const matches = byId.get(place.thread) ?? [];
    const byDevice = device ? matches.filter((r) => dir.devices.some((d) => d.id === r.dev && (d.name.toLowerCase() === device || d.id.toLowerCase() === device))) :
      matches.filter((r) => r.dev === dev);
    // Device display names can change. The single matching thread still identifies a remote source.
    const row = byDevice.length === 1 ? byDevice[0] : device && matches.length === 1 ? matches[0] : undefined;
    if (!row) return undefined; // DeskContext can still use a saved local workspace ID.
    if (row.dm) return href([], { dm: row.id });
    const side: string[] = [];
    let main = row;
    while (main.branch && !side.includes(main.id)) {
      const parent = byId.get(main.branch.parent)?.find((r) => r.dev === row.dev);
      if (!parent) break;
      side.unshift(main.id);
      main = parent;
    }
    return href(["c", main.dev, main.ws, main.id], side.length ? { side: side.join(".") } : undefined);
  };
}

/**
 * Every conversation on every device, newest first. Encrypted browser-local summaries paint while devices are offline or loading; each
 * successful device answer replaces its saved list and refreshes the local copy.
 */
function useAllChats(dir: Directory) {
  const [saved, setSaved] = useState<(ThreadSummary & { dev: string })[] | null>(null);
  const [live, setLive] = useState<Record<string, ThreadSummary[]>>({}), [mute, setMute] = useState<Record<string, true>>({}); // the last list of each device; which did not answer the last time
  const asks = useRef(new Map<string, { again: boolean }>());
  const [pending, setPending] = useState(true);
  const unknown = dir.loading && !dir.devices.length; // not even from last time
  const allDeviceKey = dir.devices.map((d) => d.id).sort().join(",");
  useEffect(() => {
    if (unknown) return;
    let alive = true;
    void Promise.all(dir.devices.map(async (d) => ({ dev: d.id, items: await readCachedChats(d.id) })))
      .then((lists) => { if (alive) setSaved(lists.flatMap(({ dev, items }) => (items ?? []).map((t) => ({ ...t, dev })))); });
    return () => { alive = false; };
  }, [allDeviceKey, unknown]);
  const key = dir.devices.filter((d) => d.online).map((d) => d.id).join(",");
  // One question at a time per device, so that an older list never replaces a newer one. A device that misses one keeps the list it gave.
  const ask = async (id: string): Promise<void> => {
    const now = asks.current.get(id);
    if (now) { now.again = true; return; }
    const me = { again: false };
    asks.current.set(id, me);
    try { const l = await rpc<ThreadSummary[]>(id, "chat.threads"); setLive((p) => ({ ...p, [id]: l })); setMute(({ [id]: _, ...p }) => p); void writeCachedChats(id, l); }
    catch { setMute((p) => ({ ...p, [id]: true })); }
    asks.current.delete(id);
    if (me.again) { await new Promise((r) => setTimeout(r, 300)); return ask(id); }
  };
  useEffect(() => {
    if (dir.loading) return;
    let alive = true;
    const run = async () => { await Promise.all(key.split(",").filter(Boolean).map(ask)); if (alive) setPending(false); };
    void run();
    const again = () => { if (!document.hidden) void run(); }; // also at once when you come back to the tab
    const t = setInterval(again, 10_000);
    document.addEventListener("visibilitychange", again);
    return () => { alive = false; clearInterval(t); document.removeEventListener("visibilitychange", again); };
  }, [key, dir.loading]);
  // The devices carry each other's lists, sealed for this browser: they fill in for one that is switched off.
  const off = dir.devices.filter((d) => !d.online).map((d) => d.id).sort().join(","), carrier = dir.devices.find((d) => d.online && d.protocol >= 51)?.id ?? "";
  useEffect(() => {
    if (!off || !carrier || saved === null) return;
    let alive = true;
    void (async () => {
      const lists = await rpc<{ dev: string; at: number; sealed: string }[]>(carrier, "chat.lists").catch(() => []);
      for (const l of lists.filter((x) => off.split(",").includes(x.dev))) {
        const open = await openNotice(l.sealed), list = open?.dev === l.dev ? await takeCarriedChats(l.dev, l.at, open.chats) : null;
        if (alive && list) setSaved((p) => [...(p ?? []).filter((t) => t.dev !== l.dev), ...list.map((t) => ({ ...t, dev: l.dev }))]);
      }
    })();
    return () => { alive = false; };
  }, [off, carrier, saved === null]);
  useLiveEvents((e) => {
    if (e.t !== "changed" || e.ev !== "chat" || !key.split(",").includes(e.dev)) return;
    void ask(e.dev);
  }, [key]);
  const known = new Set(dir.devices.map((d) => d.id)), answered = new Set(Object.keys(live));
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
  const failed = dir.devices.filter((d) => mute[d.id] && !live[d.id] && d.online).map((d) => d.name);
  return { rows, failed, stale, ready: saved !== null || answered.size > 0, settled: !pending && !dir.loading && saved !== null };
}

type Talks = { desks: DeskOn[]; people: Persona[] };
/** The direct messages: as saved in this browser until the devices have answered. */
function useTalks(now: Talks, loading: boolean): Talks {
  const [saved, setSaved] = useState<Talks | null>(null), text = loading ? "" : JSON.stringify(now);
  useEffect(() => { let alive = true; void readCachedSchedule<Talks>("@talks").then((c) => { if (alive && Array.isArray(c?.value?.desks) && Array.isArray(c.value.people)) setSaved({ desks: c.value.desks.map((d) => ({ ...d, state: "idle", now: undefined })), people: c.value.people }); }, () => {}); return () => { alive = false; }; }, []);
  useEffect(() => { if (!text) return; const t = setTimeout(() => void writeCachedSchedule("@talks", JSON.parse(text)), 2000); return () => clearTimeout(t); }, [text]);
  return loading && saved ? saved : now;
}

/**
 * Chats (#/): every conversation on every device and with every agent, in one window. The list is on the left; the open conversation, or a
 * new chat, on the right (on a phone, one at a time). It uses the same conversation view as a workspace's Agent tab; that tab stays where
 * it was, for when you go to a workspace yourself. Direct messages with agents are in the same list; notifications share the sidebar.
 */
export function ChatsPage({ route }: { route: Route }) {
  const dir = useDirectory();
  const unread = useInboxCount();
  const [side, setSide] = useFlag("chat-side", true);
  const [a, dev = "", ws = "", thread = ""] = route.parts;
  const open = a === "c" && !!dev && !!ws && !!thread;
  const fresh = route.q.get("new") === "1" || a === "new";
  const notes = route.q.get("view") === "notifications" || a === "inbox";
  const dm = route.q.get("dm");
  useFocusView(!!dm);
  useMemo(() => takeJump(route.q, open ? thread : dm ?? ""), [route]); // before the conversation is shown, which looks whether it is opened for one message
  const people = useAgentDirectory(dir);
  const sessions = useDesks(people.able, dm ? 4000 : 10_000);
  const all = useAllChats(dir), since = useUnread();
  const loading = people.loading || !sessions.ready || !people.able.length && dir.loading;
  const talking = useTalks(people.settings?.enabled ? { desks: sessions.desks, people: people.everyone } : { desks: [], people: [] }, loading);
  const contacts = talking.desks.length ? talking.desks.flatMap((desk) => {
    const p = talking.people.find((x) => x.id === desk.id);
    return p ? [{ desk, p, status: stateOf(desk), device: people.nameOf(desk.dev), at: desk.updatedAt ?? desk.startedAt }] : [];
  }).sort((a, b) => b.at - a.at || a.p.name.localeCompare(b.p.name)) : [];
  // A direct message with an agent is a conversation like any other. It counts as working only while it answers there, not when it is busy in another chat.
  const talks: Row[] = contacts.map(({ desk, p, at }) => ({ id: desk.thread, dev: desk.dev, ws: "", agent: desk.agent, title: p.name, createdAt: desk.startedAt, updatedAt: at, turns: desk.turns, running: isBusy(desk) && !desk.now, ...(desk.preview ? { preview: desk.preview } : {}), dm: { desk, p } }));
  const rows = [...all.rows.filter((t) => !t.branch), ...talks]; // side threads live inside their conversation
  const newChat = (t: Row) => t.dm ? newDm(t.dm.desk, t.updatedAt) : !t.branch && !t.resolved && !(open && t.id === thread) && chatIsNew(t, since);
  // The one you just opened stays where it was until you leave it, instead of jumping away under your finger.
  const opened = open ? thread : dm ?? "", kept = useRef({ id: "", fresh: false });
  const wasNew = (t: Row) => t.dm ? isNew(t, since) : !t.resolved && chatIsNew(t, since);
  if (kept.current.id !== opened) { const t = rows.find((r) => r.id === opened); if (t || !opened) kept.current = { id: opened, fresh: !!t && wasNew(t) }; }
  const place = (t: Row) => newChat(t) || t.id === kept.current.id && kept.current.fresh;
  const newDm = (d: DeskOn, at: number) => d.thread !== dm && isNew({ id: d.thread, updatedAt: at, turns: d.turns, running: isBusy(d) && !d.now }, since);
  const selected = contacts.find(({ desk }) => desk.thread === dm) ?? contacts.find(({ p }) => p.id === dm);
  usePageTitle(selected?.p.name, dm ? "Direct messages" : "Chats");
  const [profile, setProfile] = useState(""), [making, setMaking] = useState(false), [held, setHeld] = useState<Row | null>(null); // the chat whose actions a long press opened
  // Only the list changes: the open conversation (and its side thread, or a new chat you are writing) stays where it is.
  const showList = (v: string) => go(a === "inbox" ? [] : route.parts, { ...Object.fromEntries(route.q), m: undefined, view: v === "chats" ? undefined : v });
  const goChat = (t: { dev: string; ws: string; id: string }) => go(["c", t.dev, t.ws, t.id]);
  const sideToggle = <IconButton icon="sidebar" class="side-toggle" label={side ? "Hide chats" : "Show chats"} aria-pressed={side} onClick={() => setSide(!side)} />;
  const agents = dir.agents(dev);
  const view = useRef<HTMLDivElement>(null), list = useRef<{ node?: ComponentChildren; at: number; settled: boolean }>({ at: 0, settled: false });
  useSwipeBack(view, !!(open || fresh || dm), { page: () => up([]), layer: () => closeLayer("side") });
  const remove = async (t: ThreadSummary, on = dev) => {
    if (!confirm(`Delete “${t.title}”? The conversation is removed from its device and cannot be recovered.`)) return;
    try { await rpc(on, "chat.delete", { thread: t.id }); forgetConversation(on, t.id); if (t.id === thread || !open) go([]); } catch (e) { toast((e as Error).message, true); }
  };
  const rename = async (t: ThreadSummary, on = dev) => {
    const title = prompt("Rename this conversation", t.title)?.trim();
    if (!title || title === t.title) return;
    try { await rpc(on, "chat.rename", { thread: t.id, title: title.slice(0, 80) }); } catch (e) { toast((e as Error).message, true); }
  };
  // On a phone the open chat covers the list: it is then drawn again every few seconds (it shows when you swipe back), not for every word that arrives.
  const covered = !!(open || fresh || dm) && !matchMedia("(min-width: 900px)").matches;
  if (!list.current.node || !covered || !list.current.settled || Date.now() - list.current.at > 5000) list.current = { at: Date.now(), settled: all.settled,
    node: <AllChats dir={dir} all={all} rows={rows} isNew={newChat} place={place} current={open ? thread : selected?.desk.thread ?? ""} fresh={fresh} onHold={setHeld} onChannel={() => setMaking(true)} /> };
  return (
    <div class={"chatsplit"}>
      {making && <NewChannelSheet dir={dir} onClose={() => setMaking(false)} onOpen={goChat} />}
      {held && <Sheet title={isChannel(held) ? `#${held.title}` : held.title} onClose={() => setHeld(null)}><div class="menu-list">{([
        ["pencil", "Rename", () => void rename(held, held.dev)],
        held.resolved ? ["refresh", "Reopen", () => void setResolved(held.dev, held, false)] : ["check", isChannel(held) ? "Archive" : "Resolve", () => void setResolved(held.dev, held, true)],
        ["trash", "Delete", () => void remove(held, held.dev)],
      ] as [IconName, string, () => void][]).map(([icon, label, act]) => <button type="button" key={label} class={"menu-item" + (label === "Delete" ? " danger" : "")} onClick={() => { setHeld(null); act(); }}><Icon name={icon} size={16} /><span>{label}</span></button>)}</div></Sheet>}
      <div ref={view} class={"agentview" + (open || fresh || dm ? " has-main" : "") + (side ? "" : " no-side")}>
        <aside class="agent-side" aria-label="Chats">
          <div class="chats-tabs"><Segmented value={notes ? "notifications" : "chats"} label="Conversation lists" onChange={showList}
            options={[["chats", "Chats", rows.filter(newChat).length], ["notifications", "Notifications", unread]]} /></div>
          <div class="agent-side-list">{notes ? <Notifications /> : list.current.node}</div>
          <SideResizer />
        </aside>
        <section class="agent-main">
          {dm ? <>
            <BarHeader class="chat-head dm-head">
              <IconButton icon="chevron-left" label="Back to chats" class="chat-back" onClick={() => up([])} />{sideToggle}
              {selected ? <>
                <button type="button" class="dm-identity" aria-label={`Open ${selected.p.name}'s profile`} onClick={() => setProfile(selected.p.id)}>
                  <Avatar p={selected.p} svg={selected.p.avatar} size={30} />
                  <span class="dm-title">
                    <strong class="truncate">{selected.p.name}</strong>
                    <span class="dm-status small" title={`${selected.status.text} · ${selected.device}`}><i class={selected.status.tone ?? ""} /> <span class="truncate">{selected.status.text} · {selected.device}</span></span>
                  </span>
                </button>
                <a class="btn btn-ghost btn-sm dm-agent-link" href={href(["personalities", selected.p.id])} aria-label="Open agent page"><Icon name="external" size={15} /><span>Agent page</span></a>
                <SessionOptions key={selected.desk.thread} p={selected.p} desk={selected.desk}
                  devices={people.able.map((id) => ({ id, name: people.nameOf(id) }))} nameOf={people.nameOf}
                  onChange={() => { sessions.reload(); people.reload(); }}
                  onNavigate={(thread) => go([], { dm: thread })} />
              </> : <strong>Direct messages</strong>}
            </BarHeader>
            {selected && profile === selected.p.id && <ProfileSheet p={selected.p} dir={people} onClose={() => setProfile("")} onDeleted={() => { setProfile(""); go([]); }} />}
            {selected ? <DeskChat key={dm} desk={selected.desk} p={selected.p} devices={people.able.map((id) => ({ id, name: people.nameOf(id) }))} onChange={sessions.reload} sourceLink={deskLinks([...all.rows, ...talks], dir, selected.desk.dev)} /> :
              loading ? <Spinner /> : <Empty icon="message" title="Agent unavailable">Check the device connection or <a href={href(["personalities"])}>open Agents</a>.</Empty>}
          </> : open
            ? (agents.length || !dir.loading || dir.devices.length // the saved copy shows before its device answers
              ? <ThreadPane key={dev + thread} devId={dev} wsId={ws} base={[]} threadId={thread} installed={agents} sideToggle={sideToggle} onChanged={() => {}} onDelete={remove} onRename={rename} />
              : <Spinner />)
            : <NewChatPane dir={dir} sideToggle={sideToggle} onOpen={goChat} />}
        </section>
      </div>
    </div>
  );
}

function AllChats({ dir, all, rows, isNew, place, current, fresh, onHold, onChannel }: { onHold: (t: Row) => void; onChannel: () => void; dir: Directory; all: ReturnType<typeof useAllChats>; rows: Row[]; isNew: (t: Row) => boolean; /** Listed with the new ones. */ place: (t: Row) => boolean; current: string; fresh: boolean }) {
  const [q, setQ] = useState(""), [showFilters, setShowFilters] = useState(false), [device, setDevice] = useState(""), [kind, setKind] = useState(""), [agent, setAgent] = useState(""), [status, setStatus] = useState(""), [shown, setShown] = useState(PAGE);
  // a workspace's name says where a chat is; its device only when two have one by that name
  const twice = useMemo(() => { const on = new Map<string, Set<string>>(); for (const r of rows) if (!r.dm && !isChannel(r)) { const n = workspaceName(dir, r) ?? ""; on.set(n, (on.get(n) ?? new Set()).add(r.dev)); } return new Set([...on].filter(([, d]) => d.size > 1).map(([n]) => n)); }, [rows]);
  const agentsSeen = useMemo(() => [...new Set(rows.filter((r) => !r.dm && !isChannel(r)).map((r) => r.agent))].sort(), [rows]);
  const filtered = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((t) => {
      if (device && t.dev !== device) return false;
      if (kind && kind !== (t.dm ? "dms" : isChannel(t) ? "channels" : "chats")) return false;
      if (agent && (t.dm || t.agent !== agent)) return false;
      if (status === "new" && !place(t)) return false;
      if (status === "active" && !busy(t)) return false;
      if (status === "waiting" && !asking(t)) return false;
      if (status === "resolved" ? !t.resolved : t.resolved && !q) return false; // put away: under its own filter, or found by searching
      const text = `${isChannel(t) ? "#" : ""}${t.title} ${t.topic ?? ""} ${t.preview ?? ""} ${t.dm ? dir.devices.find((d) => d.id === t.dev)?.name ?? "" : workspaceName(dir, { dev: t.dev, ws: t.ws }) ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [rows, q, device, kind, agent, status, dir.devices.length]);
  const picked = !!(device || kind || agent || status), filtering = !!q || picked;
  const resolved = rows.filter((t) => t.resolved).length;
  // Channels stand above the rest, where they are easy to find again.
  const channels = filtered.filter((t) => isChannel(t)).sort((a, b) => Number(isNew(b)) - Number(isNew(a)) || movedAt(b) - movedAt(a)), others = filtered.filter((t) => !isChannel(t));
  const sorted = orderThreads(others, place).slice(0, shown);
  const reset = <T,>(set: (v: T) => void) => (v: T) => { set(v); setShown(PAGE); };
  if (!all.ready) return <Spinner />;
  if (!rows.length && !all.failed.length) return !all.settled ? <Spinner /> : (
    <Card><Empty icon="message" title="No chats yet"><p class="small">Start one with any agent on any of your devices; it stays here so you can come back to it.</p><div class="row"><Button primary icon="plus" onClick={() => go([], { new: "1" })}>New chat</Button><Button icon="hash" onClick={onChannel}>New channel</Button></div></Empty></Card>
  );
  return (
    <div class="stack">
      <div class="chats-bar">
        <div class="thread-search grow"><Icon name="search" size={14} /><input type="search" value={q} placeholder="Search chats" aria-label="Search chats" onInput={(e) => reset(setQ)(e.currentTarget.value)} /></div>
        <IconButton icon="filter" label="Filters" class={picked ? "on" : undefined} aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)} />
        <IconButton icon="hash" label="New channel" onClick={onChannel} />
        <IconButton icon="plus" label="New chat" class="chats-new" aria-pressed={fresh} onClick={() => go([], { new: "1" })} />
      </div>
      {(showFilters || picked) && <div class="chats-filters">
        <Select sm label="Device" value={device} onChange={reset(setDevice)} options={[{ value: "", label: "All devices" }, ...dir.devices.map((d) => ({ value: d.id, label: d.name, hint: d.online ? undefined : "offline" }))]} />
        <Select sm label="Kind" value={kind} onChange={reset(setKind)} options={[{ value: "", label: "All kinds" }, { value: "chats", label: "Chats only" }, { value: "channels", label: "Channels only" }, { value: "dms", label: "DMs only" }]} />
        <Select sm label="Agent" value={agent} onChange={reset(setAgent)} options={[{ value: "", label: "All agents" }, ...agentsSeen.map((a) => ({ value: a, label: AGENT_LABEL[a] ?? a }))]} />
        <Select sm label="Status" value={status} onChange={reset(setStatus)} options={STATUS.map(([value, label]) => ({ value, label }))} />
        {picked && <Button sm ghost onClick={() => { setDevice(""); setKind(""); setAgent(""); setStatus(""); setShown(PAGE); setShowFilters(false); }}>Clear</Button>}
      </div>}
      {all.failed.length > 0 && <p class="faint xs">Could not reach {all.failed.join(", ")}: its chats are not listed right now.</p>}
      {!filtered.length ? <p class="faint small center">{filtering ? "No chats match." : "No open chats."}</p> : <>
        {channels.length > 0 && <section>
          <h2 class="thread-day">Channels</h2>
          <ul class="threads">{channels.map((t) => <ChatRow key={t.dev + t.id} t={t} dir={dir} sel={t.id === current} fresh={isNew(t)} twice={twice} onHold={onHold} />)}</ul>
        </section>}
        {groupThreads(sorted, "", Date.now(), place).map(([title, list]) => (
          <section key={title}>
            <h2 class="thread-day">{title}</h2>
            <ul class="threads">{list.map((t) => t.dm ? <DmRow key={t.dev + t.id} t={t} dm={t.dm} dir={dir} sel={t.id === current} fresh={isNew(t)} /> : <ChatRow key={t.dev + t.id} t={t} dir={dir} sel={t.id === current} fresh={isNew(t)} twice={twice} onHold={onHold} />)}</ul>
          </section>
        ))}
        <div class="row chats-more">
          {others.length > 0 && <span class="faint xs">{Math.min(shown, others.length)} of {others.length}</span>}
          {others.length > shown && <Button sm onClick={() => setShown(shown + PAGE)}>Show more</Button>}
        </div>
      </>}
      {resolved > 0 && !filtering && <button type="button" class="thread-day thread-fold" onClick={() => reset(setStatus)("resolved")}><Icon name="chevron-right" size={12} />{RESOLVED} ({resolved})</button>}
    </div>
  );
}

const AGENT_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "opencode", antigravity: "Antigravity" };

const NewDot = () => <i class="new-dot" role="img" aria-label="New messages" title="New messages" />;

/** One conversation in two lines: what it is and when, then where it is and how it stands. */
function ChatLine({ warm, onHold, to, face, title, at, where, tip, sub, count = 0, sel, fresh }: { warm: () => void; onHold?: () => void; to: string; face: ComponentChildren; title: string; at: number; where: string; tip: string; sub: ComponentChildren; count?: number; sel: boolean; fresh: boolean }) {
  return <li class={"thread" + (sel ? " sel" : fresh ? " is-new" : "")}>
    <a class="thread-link" href={to} onPointerDown={warm} onContextMenu={(e) => { if (touchFirst()) { e.preventDefault(); onHold?.(); } }} aria-current={sel ? "true" : undefined} title={`${title}\n${tip}`}>
      {face}
      <span class="thread-main">
        <span class="thread-top"><span class="thread-title truncate">{title}</span><time class="thread-when" dateTime={new Date(at).toISOString()}>{shortWhen(at)}</time></span>
        <span class="thread-line">{where && <span class="thread-where truncate">{where}</span>}<span class="thread-sub truncate">{sub}</span>
          {count > 0 && <span class="thread-count" role="img" aria-label={`${count} side thread${count === 1 ? "" : "s"}`}><Icon name="thread" size={11} />{count}</span>}{fresh && <NewDot />}</span>
      </span>
    </a>
  </li>;
}

/** A direct message: the agent's own face instead of a coding agent's mark. */
function DmRow({ t, dm: { desk, p }, dir, sel, fresh }: { t: Row; dm: NonNullable<Row["dm"]>; dir: Directory; sel: boolean; fresh: boolean }) {
  const status = stateOf(desk), on = isBusy(desk);
  return <ChatLine warm={() => warmThread(t.dev, t.id)} to={href([], { dm: t.id })} sel={sel} fresh={fresh} title={p.name} at={movedAt(t)} where="DM" tip={`Direct message · ${dir.devices.find((d) => d.id === t.dev)?.name ?? ""} · ${status.text}`}
    face={<span class="thread-mark"><Avatar p={p} svg={p.avatar} size={30} />{on && <i class="live" />}</span>}
    sub={t.running ? <b class="live-text">Working…</b> : desk.state === "limit" ? <b class="warn-text">{status.text}</b> : t.preview || "No messages yet"} />;
}

function ChatRow({ t, dir, sel, fresh, twice, onHold }: { onHold: (t: Row) => void; t: Row; dir: Directory; sel: boolean; /** Something new in it. */ fresh: boolean; twice: Set<string> }) {
  const ws = workspaceName(dir, { dev: t.dev, ws: t.ws }) ?? "", device = dir.devices.find((d) => d.id === t.dev)?.name ?? "", name = AGENT_LABEL[t.agent] ?? t.agent, channel = isChannel(t), working = channel ? (t.participants ?? []).filter((p) => p.status === "working") : [];
  const sub = t.waiting || t.threads?.some((k) => k.waiting) ? <b class="warn-text">{t.waiting ? "Needs your answer" : "A thread needs your answer"}</b> : working.length ? <b class="live-text">{working.length > 1 ? `${working.length} agents are working…` : `${working[0]!.name} is working…`}</b> : t.running ? <b class="live-text">Working…</b> : t.threads?.some((k) => k.running) ? <b class="live-text">A thread is working…</b>
    : t.handedOver ? `Moved to ${t.handedOver.device}` : t.limitWait ? <b class="live-text">{t.limitWait.kind === "busy" ? "Waiting for an agent slot" : "Waiting for usage reset"}</b> : t.last === "error" ? <span class="err-text">Ended with an error</span> : t.preview || (channel ? t.topic || "No messages yet" : name);
  return <ChatLine warm={() => warmThread(t.dev, t.id)} onHold={() => onHold(t)} to={href(["c", t.dev, t.ws, t.id])} sel={sel} fresh={fresh} title={t.title} at={movedAt(t)} where={channel ? "" : twice.has(ws) ? `${ws} · ${device}` : ws || device} tip={[channel ? t.topic || "Channel" : name, ws, device, t.cached && "saved copy, its device is offline"].filter(Boolean).join(" · ")}
    face={channel ? <span class="thread-mark"><ChannelMark />{working.length > 0 && <i class="live" />}</span> : <ThreadMark t={t} name={name} />} sub={sub} count={t.threads?.filter((k) => k.turns > 0 || k.running).length} />;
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
    <IconButton icon="chevron-left" label="Back to chats" class="chat-back" onClick={() => up([])} />{sideToggle}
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
