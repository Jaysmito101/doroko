import { MARKS } from "../shared/follow.ts";
import { createPortal } from "preact/compat";
import { useEffect, useState } from "preact/hooks";
import type { Block, ThreadSummary, Turn } from "../shared/agentchat.ts";
import { DESK_WS, type DeskPlace, type DeskView, type Speak } from "../shared/desk.ts";
import { handleOf, refOf, taggedIn, type Persona, type PersonaState } from "../shared/persona.ts";
import { ago, rpc, toast, useLoad } from "./api.ts";
import { type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { Composer, type Prefill, quoted } from "./chat/composer.tsx";
import { sendMessage, Transcript, useThread } from "./chat/thread.tsx";
import { useSeenThread } from "./inbox.tsx";
import { Icon } from "./icons.tsx";
import { Menu } from "./menu.tsx";
import { go, href } from "./router.ts";
import { AGENT_NAME } from "./calendar/directory.tsx";
import { Avatar, ChatParticipants, usePeople } from "./persona.tsx";
import { copyRoom, sizeText } from "./room.tsx";
import { Button, Empty, Field, IconButton, Notice, Select, Sheet, Spinner } from "./ui.tsx";

/** Agents at work (shared/desk.ts): starting one, and its own page with everything it said and did, wherever it was called. */
export type DeskOn = DeskView & { dev: string };
/** The coding agents that can be kept away from files (daemon/mindengine.ts). */
const MINDS = ["claude-code", "codex", "opencode"];

/** The sessions on every online device, looked at every few seconds while the page is open. */
export function useDesks(devs: string[], every = 4000): { desks: DeskOn[]; ready: boolean; reload: () => void } {
  const [got, setGot] = useState<Record<string, DeskOn[]>>({}), [n, setN] = useState(0), key = devs.join(",");
  useEffect(() => {
    let alive = true;
    if (!key) return;
    const run = () => { if (!document.hidden) for (const dev of key.split(",").filter(Boolean)) rpc<DeskView[]>(dev, "desk.list").then((l) => { if (alive) setGot((p) => ({ ...p, [dev]: l.map((d) => ({ ...d, dev })) })); }, () => { if (alive) setGot((p) => ({ ...p, [dev]: p[dev] ?? [] })); }); };
    run();
    const t = setInterval(run, every);
    return () => { alive = false; clearInterval(t); };
  }, [key, n, every]);
  return { desks: devs.flatMap((d) => got[d] ?? []), ready: devs.every((d) => d in got), reload: () => setN((v) => v + 1) };
}
export function stateOf(d: DeskView | undefined): { text: string; tone?: "ok" | "warn" } {
  if (!d) return { text: "Not started" };
  if (d.state === "limit") return { text: `Out of quota${d.limitUntil ? ` until ${new Date(d.limitUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}`, tone: "warn" };
  if (d.state === "idle") return { text: d.queue.length ? `${d.queue.length} waiting` : "Idle" };
  return { text: `${d.state === "helper" ? "Helper at work" : "Working"}${d.now ? ` in ${d.now.title}` : ""}${d.queue.length ? ` · ${d.queue.length} waiting` : ""}`, tone: "ok" };
}
const tokens = (n: number) => n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
const placeHref = (dev: string, p: DeskPlace) => p.device || !p.ws || p.ws === DESK_WS ? undefined : href(["c", dev, p.ws, p.thread]);

/** Choose where and on what it runs: to start it, change it, or hand it over to another device. */
function EngineSheet({ title, action, devices, hint, onClose, onGo }: { title: string; action: string; devices: { id: string; name: string }[]; hint: string; onClose: () => void; onGo: (dev: string, e: { agent: string; model?: string; effort?: string }) => Promise<void> }) {
  const [picked, setPicked] = useState(devices[0]?.id ?? ""), [busy, setBusy] = useState(false);
  const agents = useLoad<AgentInfo[]>(() => picked ? rpc(picked, "agents.detect") : Promise.resolve([]), [picked]), installed = (agents.data ?? []).filter((a) => a.installed && MINDS.includes(a.id)), choice = useAgentChoice(picked, installed);
  return <Sheet title={title} onClose={onClose} scrollable><form class="stack" onSubmit={(e) => { e.preventDefault(); if (busy || !choice.sel) return; setBusy(true); void onGo(picked, { agent: choice.sel, ...choice.options }).then(onClose, (x) => { toast((x as Error).message, true); setBusy(false); }); }}>
    {devices.length > 1 && <Field label="Device" id="d-dev"><Select id="d-dev" value={picked} onChange={setPicked} options={devices.map((d) => ({ value: d.id, label: d.name }))} /></Field>}
    {agents.loading ? <Spinner /> : installed.length ? <AgentPicker choice={choice} installed={installed} /> : <Notice tone="warn">{agents.error || "This device has no coding agent that can be kept away from files (Claude Code, Codex or opencode)."}</Notice>}
    <Button type="submit" block primary disabled={busy || !choice.sel || agents.loading}>{busy ? "One moment…" : action}</Button>
    <p class="faint small">{hint}</p>
  </form></Sheet>;
}

type SessionProps = { p: Persona; devices: { id: string; name: string }[]; nameOf: (id: string) => string; onChange: () => void };

function sessionCall(desk: DeskOn, onChange: () => void, onEnd?: () => void) {
  return async (method: string, more: Record<string, unknown> = {}, done = "") => {
    try {
      await rpc(desk.dev, method, { persona: desk.id, ...more });
      if (done) toast(done);
      if (method === "desk.end") onEnd?.();
    } catch (e) { toast((e as Error).message, true); }
    onChange();
  };
}

export function SessionOptions({ p, desk, devices, nameOf, onChange, onNavigate }: SessionProps & { desk: DeskOn; onNavigate?: (thread?: string) => void }) {
  const [sheet, setSheet] = useState<"engine" | "move" | null>(null);
  const call = sessionCall(desk, onChange, () => onNavigate?.());
  const move = async (dev: string, e: { agent: string; model?: string; effort?: string }) => {
    const { carry } = await rpc<{ carry: string }>(desk.dev, "desk.carry", { persona: p.id });
    await rpc(dev, "persona.put", { persona: p }); // it may not have reached that device yet
    if (desk.room?.files) { toast(`Taking ${p.name}'s files along…`); await copyRoom(desk.dev, dev, p.id); } // first: if this fails, it simply stays
    const next = await rpc<DeskView>(dev, "desk.start", { persona: p.id, ...e, ...(carry ? { carry } : {}) });
    const there = await rpc<PersonaState>(dev, "persona.list").then((s) => s.personas.find((x) => x.id === p.id), () => undefined);
    if (there?.home) await rpc(desk.dev, "persona.put", { persona: there }).catch(() => {}); // the old one knows where it lives now, and does not erase that
    await rpc(desk.dev, "desk.end", { persona: p.id }); // only once the other one has it
    if (desk.room?.files) await rpc(desk.dev, "desk.room.leave", { persona: p.id }).catch((e) => toast((e as Error).message, true));
    toast(`${p.name} moved to ${nameOf(dev)}`); onChange(); onNavigate?.(next.thread);
  };
  return <>
    <Menu label="Session options" title={p.name} items={[
      { icon: "settings", label: "Change agent or model", hint: desk.model, onClick: () => setSheet("engine") },
      devices.some((d) => d.id !== desk.dev) && { icon: "share", label: "Hand over to another device", onClick: () => setSheet("move") },
      { icon: "minimize", label: "Compact its memory", hint: desk.context ? `${tokens(desk.context)} of ${tokens(desk.compactAt)}` : undefined, onClick: () => void call("desk.compact", {}, "It is summing up what it knows") },
      { icon: "refresh", label: "Start fresh", hint: "forgets its chats", onClick: () => { if (confirm(`Let ${p.name} forget every conversation so far? Its notes, habits and files stay.`)) void call("desk.restart", {}, "It starts fresh with the next message"); } },
      { icon: "trash", label: "End its session", danger: true, onClick: () => { if (confirm(`End ${p.name}'s session? Its history here is removed. What it wrote in your chats stays, and so do its own files.`)) void call("desk.end"); } },
    ]} />
    {sheet && createPortal(<>
      {sheet === "engine" && <EngineSheet title="Change agent or model" action="Change" devices={devices.filter((d) => d.id === desk.dev)} hint="Another model keeps the session. Another coding agent starts a new one from its summary and recent history." onClose={() => setSheet(null)} onGo={async (dev, e) => { await rpc(dev, "desk.set", { persona: p.id, ...e }); onChange(); }} />}
      {sheet === "move" && <EngineSheet title={`Hand ${p.name} over`} action="Hand over" devices={devices.filter((d) => d.id !== desk.dev)} hint="It takes its files, summary and recent history along. Messages still waiting here are dropped." onClose={() => setSheet(null)} onGo={move} />}
    </>, document.body)}
  </>;
}

export function AgentPage({ p, desk, devices, nameOf, onChange, onProfile }: SessionProps & { desk?: DeskOn; onProfile: () => void }) {
  const [starting, setStarting] = useState(false);
  const call = desk && sessionCall(desk, onChange);
  const now = stateOf(desk), home = !desk && p.home ? p.home.name : "";
  return <main class="desk">
    <header class="desk-head">
      <IconButton icon="chevron-left" label="All agents" onClick={() => go(["personalities"])} />
      <Avatar p={p} svg={p.avatar} size={36} />
      <div class="desk-title"><b class="truncate">{p.name}</b><span class={"small truncate " + (now.tone === "ok" ? "live-text" : now.tone === "warn" ? "warn-text" : "faint")}>{now.text}</span></div>
      {desk && call && desk.state !== "idle" && desk.state !== "limit" && <Button sm icon="stop" onClick={() => void call("desk.stop")}>Stop</Button>}
      <Button sm onClick={onProfile}>Profile</Button>
      {desk && <SessionOptions key={desk.thread} p={p} desk={desk} devices={devices} nameOf={nameOf} onChange={onChange} />}
    </header>
    {desk && call && <DeskStrip desk={desk} device={nameOf(desk.dev)} call={call} onFiles={onProfile} />}
    {desk ? <DeskChat key={desk.thread} desk={desk} p={p} devices={devices} onChange={onChange} />
      : <Empty icon="smile" title={home ? `Its session is on ${home}` : "Not started"}>{home ? "Bring that device online to see it or hand it over." : "Start its session to call it into your chats with @. It has one memory for all of them, and works through helpers: it never touches your files itself."}
        {devices.length > 0 && <Button primary onClick={() => setStarting(true)}>{home ? "Start a new session here" : "Start session"}</Button>}</Empty>}
    {starting && <EngineSheet title={`Start ${p.name}`} action="Start" devices={devices} hint="Fixed until you change it. Helpers use the agent and model of the chat they work for." onClose={() => setStarting(false)} onGo={async (dev, e) => { await rpc(dev, "persona.put", { persona: p }); await rpc(dev, "desk.start", { persona: p.id, ...e }); onChange(); }} />}
  </main>;
}
const SPEAKS = [["0", "Never", "Only answers when called"], ["1", "Rarely", "Follows your chats, reads up to 3 more a day by itself, and writes to you or other agents just to talk up to 3 times"], ["2", "Sometimes", "Follows your chats, reads up to 8 more a day by itself, and writes to you or other agents just to talk up to 8 times"], ["3", "Often", "Follows your chats, reads up to 20 more a day by itself, and writes to you or other agents just to talk up to 16 times"]] as const;
/** The session in one line: where it runs, how full its memory is, how often it speaks up, and whatever is going on, each with its own way out. */
function DeskStrip({ desk, device, call, onFiles }: { desk: DeskOn; device: string; onFiles: () => void; call: (method: string, more?: Record<string, unknown>, done?: string) => Promise<void> }) {
  const full = desk.context ? Math.min(100, Math.round(desk.context / desk.compactAt * 100)) : 0, on = `${device} · ${AGENT_NAME[desk.agent] ?? desk.agent}`;
  return <section class="desk-strip" aria-label="Session">
    <span class="desk-fact" title={[on, desk.model, desk.effort].filter(Boolean).join(" · ")}><Icon name="monitor" size={13} />{on}</span>
    <span class="desk-fact" title={`${tokens(desk.context ?? 0)} of ${tokens(desk.compactAt)} tokens. When it is full, it sums up what it knows and carries on.`}><progress max={100} value={full} aria-label="How full its memory is" />{full}% full</span>
    <span class="desk-fact" title={`While you have Doroko open, it reads along in chats that concern it, mostly once they are quiet. It also reads what it is drawn to by itself. Today it read ${desk.looked?.n ?? 0} times, ${tokens(desk.looked?.tokens ?? 0)} tokens.`}><Icon name="message" size={13} />Speaks up<Select sm inline label="How often it speaks up uninvited" value={String(desk.speak)} options={SPEAKS.map(([value, label, hint]) => ({ value, label, hint }))} onChange={(v) => void call("desk.set", { speak: Number(v) as Speak })} /></span>
    <button type="button" class="desk-fact desk-files" title="What it keeps for itself: lists, tables, documents, pictures" onClick={onFiles}><Icon name="folder" size={13} />{desk.room?.files ? `${desk.room.files} ${desk.room.files === 1 ? "file" : "files"} · ${sizeText(desk.room.bytes)}` : "Files"}</button>
    {!!desk.drawn?.length && <span class="desk-fact truncate" title={`What it likes to read about, from notes/interests.md in its files.${desk.following ? ` It follows ${desk.following} ${desk.following === 1 ? "chat" : "chats"} (notes/following.md).` : ""}`}><Icon name="eye" size={13} />Drawn to {desk.drawn.join(", ")}</span>}
    {desk.helpers.map((h) => <span class="desk-pill" key={h.thread}><i class={h.running ? "on" : ""} />Helper in {h.wsName}
      <IconButton icon={h.running ? "stop" : "x"} label={h.running ? "Stop this helper" : "End this helper: the next task starts a new one"} onClick={() => void rpc(desk.dev, h.running ? "chat.stop" : "chat.delete", { thread: h.thread }).then(() => call("desk.list"), (e) => toast((e as Error).message, true))} /></span>)}
    {desk.queue.map((q) => <span class="desk-pill" key={q.id} title={q.prompt}><Icon name="history" size={12} /><span class="truncate">{q.title}</span><IconButton icon="x" label="Remove from its queue" onClick={() => void call("desk.drop", { id: q.id })} /></span>)}
    {desk.plans?.map((plan) => <span class="desk-pill desk-plan" key={plan.id} title={plan.task}>
      <Icon name={plan.kind === "watch" ? "eye" : "history"} size={12} />
      <span class="truncate">{plan.kind === "watch" ? "Watching" : "Scheduled"} · {plan.task}</span>
      <span>{plan.at ? new Date(plan.at).toLocaleString() + (plan.every ? `, then every ${plan.every % 1440 === 0 ? `${plan.every / 1440} d` : plan.every % 60 === 0 ? `${plan.every / 60} h` : `${plan.every} min`}` : "") : plan.until ? "Until " + new Date(plan.until).toLocaleString() : "Until stopped"} · {plan.reply ? "Thread" : "DM"}{plan.last ? ` · read ${new Date(plan.last.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}</span>
      <IconButton icon="x" label={plan.kind === "watch" ? "Stop watching" : "Cancel scheduled task"} onClick={() => void call("desk.cancelPlan", { id: plan.id })} />
    </span>)}
    {desk.errands.map((e) => <span class="desk-pill" key={e.id}><Icon name="share" size={12} />Waiting for {e.device}<IconButton icon="x" label="Cancel this errand" onClick={() => void call("desk.cancel", { id: e.id })} /></span>)}
  </section>;
}
/** Its workers for the cards of channels, on every online device: they are not among the person's own chats. */
function Workers({ persona, name, devices }: { persona: string; name: string; devices: { id: string; name: string }[] }) {
  const [open, setOpen] = useState(false), key = devices.map((d) => d.id).join(",");
  const found = useLoad(async () => (await Promise.all(devices.map((d) => rpc<ThreadSummary[]>(d.id, "chat.threads", { worker: persona }).then(
    (l) => l.filter((t) => t.worker?.persona === persona).map((t) => ({ ...t, dev: d.id, device: d.name })), // an older daemon answers with every chat
    () => [])))).flat().sort((a, b) => b.updatedAt - a.updatedAt), [persona, key], 5000);
  const list = found.data ?? [], running = list.filter((t) => t.running).length;
  if (!list.length) return null;
  return <div class="chat-presence">
    <Button sm ghost icon="agent" onClick={() => setOpen(true)}>Workers · {running ? `${running} running` : list.length}</Button>
    {open && createPortal(<Sheet title={`Workers of ${name}`} onClose={() => setOpen(false)} scrollable><div class="menu-list">{list.map((t) =>
      <a class="menu-item" key={t.dev + t.id} href={href(["c", t.dev, t.ws, t.id])}><Icon name="agent" size={16} />
        <span>{t.title}<small class="faint">{t.running ? "Running" : ago(t.updatedAt)} · {t.device}</small></span></a>)}</div></Sheet>, document.body)}
  </div>;
}
export function DeskChat({ desk, p, devices, onChange, sourceLink }: { desk: DeskOn; devices: { id: string; name: string }[]; p: Persona; onChange: () => void; sourceLink?: (place: DeskPlace) => string | undefined }) {
  const name = p.name;
  const { turns, meta, error, refresh } = useThread(desk.dev, DESK_WS, desk.thread);
  const people = usePeople(desk.dev, !!meta?.agents), [prefill, setPrefill] = useState<Prefill>();
  useSeenThread(desk.dev, desk.thread);
  return <div class="chat desk-chat"><div class="chat-body">
    <Workers persona={p.id} name={name} devices={devices} />
    {meta && <ChatParticipants dev={desk.dev} meta={meta} onChanged={() => void refresh()} />}
    {error && <Notice tone="danger">{error}</Notice>}
    {meta ? !turns.length ? <Empty icon="message" title={`Message ${name}`}>You can also tag @{handleOf(name)} in another chat.</Empty> :
      <Transcript turns={turns} at={{ devId: desk.dev, wsId: DESK_WS, threadId: desk.thread }} who={{ name, persona: refOf(p) }} reading={meta.reading} desk={{ sourceLink }} onQuote={(text) => setPrefill({ text: quoted(text), n: Date.now(), append: true })} /> :
      !error && <Spinner />}
    <Composer people={people.filter((x) => x.id !== p.id).map((x) => ({ id: handleOf(x.name), label: x.name, hint: x.home ? `invited to this DM · on ${x.home.name}` : "not started: open Agents to start it", icon: "smile" as const }))} dev={desk.dev} id={desk.thread} prefill={prefill} floating placeholder={`Message ${name}`} disabled={!meta} onSend={async (o) => { const who = taggedIn(o.text, people); const t = await sendMessage(desk.dev, DESK_WS, o, { agent: desk.agent, thread: desk.thread, participate: true, ...(who.ids.length ? { tag: who.ids, only: who.only } : {}) }); if (!t) return false; void refresh(); onChange(); return true; }} />
  </div></div>;
}

// ---------------- in a conversation ----------------
/** On an agent's own page: which chat a reply went to. */
export function DeskContext({ dev, turn, source }: { dev: string; turn: Turn; source?: string }) {
  const [notes, setNotes] = useState(false);
  const p = turn.place;
  if (!p) return null;
  const to = source ?? (p.ws === DESK_WS && !p.device ? href([], { dm: p.thread }) : placeHref(dev, p));
  const title = p.title || "Conversation", k = turn.kept, date = new Date(turn.startedAt);
  const location = [p.wsName, p.device].filter(Boolean).join(" · ");
  return <div class="desk-context">
    <div class="desk-source">
      <Icon name={turn.read ? "eye" : "message"} size={14} />
      <span class="desk-source-label">{turn.read ? "Read in" : turn.via === "persona" ? "From" : "Reply in"}</span>
      {to ? <a href={to} class="desk-source-link truncate" title={location ? `${title} · ${location}` : title}>{title}</a> : <span class="truncate" title={title}>{title}</span>}
      {turn.read && <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>}
      {k && Object.keys(k).length > 0 && <button type="button" class="desk-meta-toggle" aria-expanded={notes} onClick={() => setNotes(!notes)}>
        <Icon name={notes ? "chevron-down" : "chevron-right"} size={12} /> Notes
      </button>}
    </div>
    {notes && k && <>
      {location && <div class="faint">{location}</div>}
      <ul class="kept">
        {(k.mark || k.note) && <li>{k.mark && MARKS[k.mark]} {k.note || (k.mark === "agree" ? "Agreed" : k.mark === "warn" ? "Saw a risk" : "Keeps an eye on it")}</li>}
        {k.thought && <li>{k.thought}</li>}
        {k.learn && <li><b>Learned</b> {k.learn.topic}: {k.learn.text}</li>}
        {k.drawn && <li><b>Drawn to</b> {k.drawn}</li>}
        {k.back && <li><b>Looks again</b> in {k.back.days} {k.back.days === 1 ? "day" : "days"}: {k.back.what}</li>}
        {k.moved && <li class="faint">Then went to read something else</li>}
      </ul>
    </>}
  </div>;
}
export type HelperBlock = Extract<Block, { k: "helper" }>;
/** The reply a helper wrote for one task, fetched only while its card is open. */
export function useHelperTurn(dev: string, b: HelperBlock, open: boolean): Turn | undefined {
  const [turn, setTurn] = useState<Turn>();
  useEffect(() => {
    if (!open || !b.thread) return;
    let alive = true;
    const run = () => rpc<{ turns: Turn[] }>(dev, "chat.thread", { thread: b.thread, rev: 0 }).then((r) => { if (alive) setTurn(r.turns.filter((t) => t.startedAt <= b.at + 5000).at(-1) ?? r.turns.at(-1)); }, () => {});
    void run();
    const t = b.state === "running" ? setInterval(() => void run(), 2000) : undefined;
    return () => { alive = false; clearInterval(t); };
  }, [dev, b.thread, b.at, b.state, open]);
  return turn;
}
