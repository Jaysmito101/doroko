import { useEffect, useMemo, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { api, rpc } from "./api.ts";
import { type Directory, useDirectory, workspaceName } from "./calendar/directory.tsx";
import { AgentMark } from "./chat/threadlist.tsx";
import { NewChat } from "./chat/pane.tsx";
import { useAgentChoice } from "./chat/picker.tsx";
import { groupThreads, shortWhen } from "./chat/threads.ts";
import { Icon } from "./icons.tsx";
import { Notifications, useInboxCount } from "./inbox.tsx";
import { usePageTitle } from "./prefs.ts";
import { go, href } from "./router.ts";
import { Button, Card, Empty, Header, IconButton, Segmented, Select, Spinner } from "./ui.tsx";

type Row = ThreadSummary & { dev: string; cached?: boolean };
const PAGE = 25;
const STATUS = [["", "Any status"], ["active", "Working"], ["waiting", "Needs you"]] as const;

/**
 * Every conversation on every online device, newest first. The server's saved list (server/chatcache.ts) paints at once; each device's
 * live answer replaces its part as it arrives, and a device that is offline or silent keeps showing what was saved, marked as such.
 */
function useAllChats(dir: Directory) {
  const [saved, setSaved] = useState<(ThreadSummary & { dev: string })[] | null>(null);
  const [live, setLive] = useState<Record<string, ThreadSummary[] | null>>({}); // null: the device did not answer
  const [pending, setPending] = useState(true);
  useEffect(() => { void api<{ items: (ThreadSummary & { dev: string })[] }>("/api/chats/cache").then((r) => setSaved(r.ok ? r.data.items : [])); }, []);
  const key = dir.devices.filter((d) => d.online).map((d) => d.id).join(",");
  useEffect(() => {
    if (dir.loading) return;
    let alive = true;
    const run = async () => {
      const ids = key.split(",").filter(Boolean);
      await Promise.all(ids.map((id) => rpc<ThreadSummary[]>(id, "chat.threads").then((l) => { if (alive) setLive((p) => ({ ...p, [id]: l })); }, () => { if (alive) setLive((p) => ({ ...p, [id]: null })); })));
      if (alive) setPending(false);
    };
    void run();
    const t = setInterval(() => { if (!document.hidden) void run(); }, 10_000);
    return () => { alive = false; clearInterval(t); };
  }, [key, dir.loading]);
  const known = new Set(dir.devices.map((d) => d.id)), answered = new Set(Object.entries(live).filter(([, l]) => l).map(([id]) => id));
  const rows: Row[] = [];
  for (const id of answered) for (const t of live[id]!) rows.push({ ...t, dev: id });
  let stale = 0;
  for (const t of saved ?? []) if (!answered.has(t.dev) && (dir.loading || known.has(t.dev))) { rows.push({ ...t, running: false, waiting: false, cached: true }); stale++; }
  const failed = dir.devices.filter((d) => live[d.id] === null && d.online).map((d) => d.name);
  return { rows, failed, stale, ready: saved !== null || answered.size > 0, settled: !pending && !dir.loading && saved !== null };
}

/**
 * Chats (#/): one place for every conversation, on every device and with every agent, plus what agents sent you (Notifications).
 * A conversation opens in its workspace's Agent tab, where it works as it always has.
 */
export function ChatsPage({ view }: { view: string }) {
  usePageTitle("Chats");
  const dir = useDirectory();
  const unread = useInboxCount();
  const notes = view === "notifications";
  return (
    <>
      <Header title="Chats"><Button sm primary icon="plus" onClick={() => go(["new"])}>New chat</Button></Header>
      <div class="page cal-page chats-page">
        <Segmented value={notes ? "notifications" : "chats"} label="Chats or notifications" onChange={(v) => go([], v === "chats" ? undefined : { view: v })}
          options={[["chats", "Chats"], ["notifications", unread ? `Notifications (${unread > 99 ? "99+" : unread})` : "Notifications"]]} />
        {notes ? <div class="cal-agenda"><Notifications /></div> : <AllChats dir={dir} />}
      </div>
    </>
  );
}

function AllChats({ dir }: { dir: Directory }) {
  const all = useAllChats(dir);
  const [q, setQ] = useState(""), [device, setDevice] = useState(""), [agent, setAgent] = useState(""), [status, setStatus] = useState(""), [shown, setShown] = useState(PAGE);
  const rows = all.rows;
  const agentsSeen = useMemo(() => [...new Set(rows.map((r) => r.agent))].sort(), [rows]);
  const filtered = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((t) => {
      if (device && t.dev !== device) return false;
      if (agent && t.agent !== agent) return false;
      if (status === "active" && !t.running) return false;
      if (status === "waiting" && !t.waiting) return false;
      const text = `${t.title} ${t.preview ?? ""} ${workspaceName(dir, { dev: t.dev, ws: t.ws }) ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [rows, q, device, agent, status, dir.devices.length]);
  const filtering = !!(q || device || agent || status);
  const sorted = [...filtered].sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting) || b.updatedAt - a.updatedAt).slice(0, shown);
  const reset = <T,>(set: (v: T) => void) => (v: T) => { set(v); setShown(PAGE); };
  if (!all.ready) return <Spinner />;
  if (!rows.length && !all.failed.length) return !all.settled ? <Spinner /> : (
    <Card><Empty icon="message" title="No chats yet"><p class="small">Start one with any agent on any of your devices; it stays here so you can come back to it.</p><Button primary icon="plus" onClick={() => go(["new"])}>New chat</Button></Empty></Card>
  );
  return (
    <div class="stack cal-agenda">
      <div class="thread-search"><Icon name="search" size={14} /><input type="search" value={q} placeholder="Search chats" aria-label="Search chats" onInput={(e) => reset(setQ)(e.currentTarget.value)} /></div>
      <div class="chats-filters">
        <Select sm label="Device" value={device} onChange={reset(setDevice)} options={[{ value: "", label: "All devices" }, ...dir.devices.map((d) => ({ value: d.id, label: d.name, hint: d.online ? undefined : "offline" }))]} />
        <Select sm label="Agent" value={agent} onChange={reset(setAgent)} options={[{ value: "", label: "All agents" }, ...agentsSeen.map((a) => ({ value: a, label: AGENT_LABEL[a] ?? a }))]} />
        <Select sm label="Status" value={status} onChange={reset(setStatus)} options={STATUS.map(([value, label]) => ({ value, label }))} />
        {filtering && <Button sm ghost onClick={() => { setQ(""); setDevice(""); setAgent(""); setStatus(""); setShown(PAGE); }}>Clear</Button>}
      </div>
      {all.stale > 0 && <p class="faint xs">Chats on devices that are offline are the ones last saved on the server; they open once the device is back.</p>}
      {all.failed.length > 0 && <p class="faint xs">Could not reach {all.failed.join(", ")}: its chats are not listed right now.</p>}
      {!filtered.length ? <p class="faint small center">{filtering ? "No chats match." : "No chats."}</p> : <>
        {groupThreads(sorted).map(([title, list]) => (
          <section key={title}>
            <h2 class="cal-day">{title}</h2>
            <ul class="threads">{list.map((t) => <ChatRow key={t.dev + t.id} t={t} dir={dir} />)}</ul>
          </section>
        ))}
        <div class="row chats-more">
          <span class="faint xs">{Math.min(shown, filtered.length)} of {filtered.length}</span>
          {filtered.length > shown && <Button sm onClick={() => setShown(shown + PAGE)}>Show more</Button>}
        </div>
      </>}
    </div>
  );
}

const AGENT_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "opencode", antigravity: "Antigravity" };

function ChatRow({ t, dir }: { t: Row; dir: Directory }) {
  const where = [dir.devices.find((d) => d.id === t.dev)?.name, workspaceName(dir, { dev: t.dev, ws: t.ws }), t.cached && "saved"].filter(Boolean).join(" · ");
  const name = AGENT_LABEL[t.agent] ?? t.agent;
  return (
    <li class="thread">
      <a class="thread-link" href={href(["d", t.dev, "w", t.ws, "agent", "chat"], { t: t.id })}>
        <span class="thread-mark"><AgentMark agent={t.agent} name={name} />{t.running && <i class={"live" + (t.waiting ? " ask" : "")} />}</span>
        <span class="thread-main">
          <span class="thread-top"><span class="thread-title truncate">{t.title}</span><time class="thread-when" dateTime={new Date(t.updatedAt).toISOString()}>{shortWhen(t.updatedAt)}</time></span>
          <span class="thread-sub truncate">{t.waiting ? <b class="warn-text">Needs your answer</b> : t.running ? <b class="live-text">Working…</b> : t.handedOver ? `Moved to ${t.handedOver.device}` : t.last === "error" ? <span class="err-text">Ended with an error</span> : t.preview || name}</span>
          <span class="thread-sub faint truncate">{where}</span>
        </span>
      </a>
    </li>
  );
}

/** Start a conversation from here (#/new): the same screen as a workspace's new chat, with where it runs chosen at the top. */
export function NewChatPage() {
  usePageTitle("New chat");
  const dir = useDirectory();
  const [dev, setDev] = useState(""), [ws, setWs] = useState("");
  const usable = dir.devices.filter((d) => d.online && d.protocol >= 19);
  const device = dev && usable.some((d) => d.id === dev) ? dev : usable[0]?.id ?? "";
  const list = dir.ws(device), wsId = list.some((w) => w.id === ws) ? ws : list[0]?.id ?? "";
  const installed = dir.agents(device);
  const choice = useAgentChoice(device, installed);
  const head = <>
    <header class="chat-head bare"><IconButton icon="chevron-left" label="Back to chats" class="chat-back" onClick={() => go([])} /><b class="bare-title">New chat</b></header>
    <div class="newchat-where">
      <Select sm label="Device" value={device} onChange={(v) => { setDev(v); setWs(""); }} placeholder={dir.loading ? "Loading…" : "Choose…"} empty="No device online" options={usable.map((d) => ({ value: d.id, label: d.name }))} />
      <Select sm label="Workspace" value={wsId} onChange={setWs} placeholder="Workspace" empty="No workspaces" options={list.map((w) => ({ value: w.id, label: w.name }))} />
    </div>
  </>;
  if (!dir.loading && !usable.length) return <div class="newchat-page"><div class="chat newchat">{head}<div class="pad"><Empty icon="monitor" title="No device is online">Start a chat once one of your devices is connected.</Empty></div></div></div>;
  if (!device || !wsId || !installed.length) return <div class="newchat-page"><div class="chat newchat">{head}<Spinner /></div></div>;
  return <div class="newchat-page"><NewChat key={device + wsId} devId={device} wsId={wsId} wsName={list.find((w) => w.id === wsId)?.name} base={["d", device, "w", wsId, "agent", "chat"]} installed={installed} choice={choice} head={head} onSent={() => {}} /></div>;
}
