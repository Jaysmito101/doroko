import { useMemo, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { rpc, toast, useLoad } from "./api.ts";
import { type Directory, type Place, TargetPicker, targetText, usePlaceDefaults, useDirectory, workspaceName } from "./calendar/directory.tsx";
import { AgentMark } from "./chat/threadlist.tsx";
import { useAgentChoice } from "./chat/picker.tsx";
import { sendMessage } from "./chat/thread.tsx";
import { groupThreads, shortWhen } from "./chat/threads.ts";
import { Icon } from "./icons.tsx";
import { Notifications, useInboxCount } from "./inbox.tsx";
import { usePageTitle } from "./prefs.ts";
import { go, href } from "./router.ts";
import { Button, Card, Empty, ErrorBox, Field, Header, Segmented, Select, Sheet, Spinner } from "./ui.tsx";

type Row = ThreadSummary & { dev: string };
const PAGE = 25;
const STATUS = [["", "Any status"], ["active", "Working"], ["waiting", "Needs you"]] as const;

/** Every conversation on every online device, newest first. A device that does not answer is named, not hidden. */
function useAllChats(dir: Directory) {
  const online = dir.devices.filter((d) => d.online), key = online.map((d) => d.id).join(",");
  return useLoad(async () => {
    const rows: Row[] = [], failed: string[] = [];
    await Promise.all(online.map(async (d) => {
      try { for (const t of await rpc<ThreadSummary[]>(d.id, "chat.threads")) rows.push({ ...t, dev: d.id }); } catch { failed.push(d.name); }
    }));
    return { rows, failed };
  }, [key], 10_000);
}

/**
 * Chats (#/): one place for every conversation, on every device and with every agent, plus what agents sent you (Notifications).
 * A conversation opens in its workspace's Agent tab, where it works as it always has.
 */
export function ChatsPage({ view }: { view: string }) {
  usePageTitle("Chats");
  const dir = useDirectory();
  const unread = useInboxCount();
  const [creating, setCreating] = useState(false);
  const notes = view === "notifications";
  return (
    <>
      <Header title="Chats"><Button sm primary icon="plus" onClick={() => setCreating(true)}>New chat</Button></Header>
      <div class="page cal-page chats-page">
        <Segmented value={notes ? "notifications" : "chats"} label="Chats or notifications" onChange={(v) => go([], v === "chats" ? undefined : { view: v })}
          options={[["chats", "Chats"], ["notifications", unread ? `Notifications (${unread > 99 ? "99+" : unread})` : "Notifications"]]} />
        {notes ? <div class="cal-agenda"><Notifications /></div> : <AllChats dir={dir} onNew={() => setCreating(true)} />}
      </div>
      {creating && <NewChatSheet dir={dir} onClose={() => setCreating(false)} />}
    </>
  );
}

function AllChats({ dir, onNew }: { dir: Directory; onNew: () => void }) {
  const all = useAllChats(dir);
  const [q, setQ] = useState(""), [device, setDevice] = useState(""), [agent, setAgent] = useState(""), [status, setStatus] = useState(""), [shown, setShown] = useState(PAGE);
  const rows = all.data?.rows ?? [];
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
  if (all.error) return <ErrorBox msg={all.error} retry={all.reload} />;
  if (!all.data) return <Spinner />;
  if (!rows.length && !all.data.failed.length) return (
    <Card><Empty icon="message" title="No chats yet"><p class="small">Start one with any agent on any of your devices; it stays here so you can come back to it.</p><Button primary icon="plus" onClick={onNew}>New chat</Button></Empty></Card>
  );
  const device1 = dir.devices.find((d) => d.id === device);
  return (
    <div class="stack cal-agenda">
      <div class="thread-search"><Icon name="search" size={14} /><input type="search" value={q} placeholder="Search chats" aria-label="Search chats" onInput={(e) => reset(setQ)(e.currentTarget.value)} /></div>
      <div class="chats-filters">
        <Select sm label="Device" value={device} onChange={reset(setDevice)} options={[{ value: "", label: "All devices" }, ...dir.devices.map((d) => ({ value: d.id, label: d.name, hint: d.online ? undefined : "offline" }))]} />
        <Select sm label="Agent" value={agent} onChange={reset(setAgent)} options={[{ value: "", label: "All agents" }, ...agentsSeen.map((a) => ({ value: a, label: AGENT_LABEL[a] ?? a }))]} />
        <Select sm label="Status" value={status} onChange={reset(setStatus)} options={STATUS.map(([value, label]) => ({ value, label }))} />
        {filtering && <Button sm ghost onClick={() => { setQ(""); setDevice(""); setAgent(""); setStatus(""); setShown(PAGE); }}>Clear</Button>}
      </div>
      {all.data.failed.length > 0 && <p class="faint xs">Could not reach {all.data.failed.join(", ")}: its chats are not listed right now.</p>}
      {device1 && !device1.online && <p class="faint xs">{device1.name} is offline: its chats cannot be listed.</p>}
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
  const where = [dir.devices.find((d) => d.id === t.dev)?.name, workspaceName(dir, { dev: t.dev, ws: t.ws })].filter(Boolean).join(" · ");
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

/** Start a conversation from here: pick where (device, workspace, agent), say what, and it opens in its workspace. */
function NewChatSheet({ dir, onClose }: { dir: Directory; onClose: () => void }) {
  const [place, setPlace] = useState<Place>({ dev: "", ws: "", agent: "" }), [text, setText] = useState(""), [busy, setBusy] = useState(false);
  usePlaceDefaults(dir, place, setPlace);
  const choice = useAgentChoice(place.dev, dir.agents(place.dev), place.agent);
  const online = !!dir.devices.find((d) => d.id === place.dev)?.online;
  const ready = !!text.trim() && !!place.dev && !!place.ws && !!place.agent && online;
  const start = async () => {
    setBusy(true);
    const t = await sendMessage(place.dev, place.ws, { text: text.trim(), images: [], mentions: [] }, { agent: place.agent, ...choice.options });
    if (!t) { setBusy(false); return; }
    toast("Started"); onClose();
    go(["d", place.dev, "w", place.ws, "agent", "chat"], { t: t.id });
  };
  return (
    <Sheet title="New chat" large scrollable onClose={onClose}>
      <div class="stack">
        <Field label="Message" id="nc-text"><textarea id="nc-text" rows={4} maxLength={40_000} value={text} placeholder="What should we work on?" onInput={(e) => setText(e.currentTarget.value)} /></Field>
        <TargetPicker dir={dir} value={place} onChange={setPlace} choice={choice} />
        <p class="faint xs">{place.dev && place.ws && place.agent ? `${targetText(dir, place)}. ` : ""}The agent can edit files and run commands there with full access.</p>
        <div class="cal-actions"><Button primary icon="send" disabled={busy || !ready} onClick={() => void start()}>{busy ? "Starting…" : "Start chat"}</Button><Button onClick={onClose}>Cancel</Button></div>
      </div>
    </Sheet>
  );
}
