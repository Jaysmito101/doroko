import { useEffect, useRef, useState } from "preact/hooks";
import { AgentPage, stateOf, useDesks } from "./agents.tsx";
import { RoomFiles, TextFile } from "./room.tsx";
import type { ThreadSummary, Turn } from "../shared/agentchat.ts";
import { PERSONA, cleanPersona, mergePersonas, revised, revOf, type Persona, type PersonaEvent, type PersonaRef, type PersonaSettings, type PersonaState } from "../shared/persona.ts";
import { EMOTES, REACTIONS, YOU, reactionsOn, type Emote, type Seen } from "../shared/follow.ts";
import { CHARACTER, characterEdit, characterText } from "../shared/character.ts";
import { api, rpc, toast, useLoad } from "./api.ts";
import { SHELVES, browse, fromReady, type Ready, type Shelf } from "./market.ts";
import { type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { AgentMark } from "./chat/threadlist.tsx";
import { useDirectory } from "./calendar/directory.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { Menu, type MenuItem } from "./menu.tsx";
import { usePageTitle } from "./prefs.ts";
import { go, href, type Route } from "./router.ts";
import { Badge, Button, Card, Empty, Field, Header, IconButton, Notice, Segmented, Select, Sheet, Spinner } from "./ui.tsx";

const PROTOCOL = 38;

// ---------------- portraits ----------------
/** What each device last said, so a conversation can show portraits without every poll carrying them. */
const known = new Map<string, { at: number; got: Promise<PersonaState> }>();
function listOf(dev: string, fresh = false): Promise<PersonaState> {
  const had = known.get(dev);
  if (had && !fresh) return had.got;
  const got = rpc<PersonaState>(dev, "persona.list");
  known.set(dev, { at: Date.now(), got });
  got.catch(() => known.delete(dev));
  return got;
}
/** The portrait it drew, or its emoji. The SVG is only ever an image, where nothing in it can run or load. */
export function Avatar({ p, svg, size = 24 }: { p: Pick<PersonaRef, "name" | "emoji" | "hue">; svg?: string; size?: number }) {
  return <span class="persona-av" style={{ width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.55)}px`, "--hue": String(p.hue) }} aria-hidden="true">
    {svg ? <img src={"data:image/svg+xml," + encodeURIComponent(svg)} alt="" /> : p.emoji}
  </span>;
}
export function RefAvatar({ dev, p, size }: { dev: string; p: PersonaRef; size?: number }) {
  const [now, setNow] = useState<Persona>();
  useEffect(() => {
    if (p.agent) return;
    let alive = true;
    const find = (s: PersonaState) => s.personas.find((x) => x.id === p.id);
    // an older reply names an older version: only a copy older than what is asked for is fetched again, and not over and over
    listOf(dev).then((s) => { const had = find(s); return (had?.updatedAt ?? 0) >= p.v || Date.now() - (known.get(dev)?.at ?? 0) < 5000 ? had : listOf(dev, true).then(find); })
      .then((x) => { if (alive) setNow(x); }, () => {});
    return () => { alive = false; };
  }, [dev, p.id, p.v]);
  if (p.agent) return <AgentMark agent={p.agent} name={p.name} />; // the chat's main agent
  return <Avatar p={now ?? p} svg={now?.avatar} size={size} />;
}

// ---------------- in a conversation ----------------
const SAYS: Record<Emote, string> = { agree: "agrees", look: "keeps an eye on it", warn: "sees a risk", done: "done", love: "loves it", laugh: "laughs", party: "celebrates" };
type On = { dev: string; thread: string; turn: Turn; /** On the message itself, not the reply. */ on?: "ask" };
const setReaction = ({ dev, thread, turn, on }: On, mark: Emote, set: boolean) =>
  rpc(dev, "chat.react", { thread, turn: turn.id, mark, set, ...(on ? { on } : {}) }).catch((e) => toast(/invalid request|unknown method/i.test((e as Error).message) ? "Update this device's daemon to react" : (e as Error).message, true));
/** Who read a message, or (without `on`) a reply. A message of its own that nobody answers in place has what was noted on it as well. */
const readersOn = (turn: Turn, on?: "ask"): Seen[] => [...new Map<string, Seen>([...(turn.reads ?? []).filter((r) => r.on === on).map((r) => ({ ...r, on: undefined })), ...(!!turn.message === !!on ? turn.seen ?? [] : [])].map((r) => [r.id, r])).values()];
/** Under a message or a reply: one quiet line with the reactions, and who read it. Tap one to add or take back yours; the names say who and why. */
export function Reactions({ can, ...at }: On & { /** Whether the person can react here. */ can: boolean }) {
  const { dev, turn, on } = at, [open, setOpen] = useState(false), marks = reactionsOn(turn, on), readers = readersOn(turn, on);
  if (!marks.length && !readers.length) return null;
  const who = new Map<string, { name: string; marks: { mark: Emote; note?: string }[] }>(readers.map((p) => [p.id, { name: p.name, marks: [] }]));
  for (const { mark, by } of marks) for (const p of by) { const x = who.get(p.id) ?? { name: p.name, marks: [] }; x.marks.push({ mark, note: p.note }); who.set(p.id, x); }
  const others = [...who].filter(([id]) => id !== YOU).map(([, x]) => x.name), moved = new Set(readers.filter((p) => p.moved).map((p) => p.id));
  const label = readers.length ? `${readers.length > 2 ? `${readers.length} agents` : readers.map((p) => p.name).join(" and ")} read this` : others.length > 2 ? `${others.length} agents` : others.join(" and ");
  return <div class="seen-box">
    <div class="seen-row">
      {marks.map(({ mark, by }) => { const mine = by.some((p) => p.id === YOU); return <button type="button" key={mark} class={`reaction ${mark}${mine ? " mine" : ""}`} aria-pressed={mine} disabled={!can} aria-label={`${by.map((p) => p.name).join(", ")}: ${SAYS[mark]}`} title={by.map((p) => p.note ? `${p.name}: ${p.note}` : p.name).join("\n")} onClick={() => void setReaction(at, mark, !mine)}><span aria-hidden="true">{REACTIONS[mark]}</span>{by.length > 1 && by.length}</button>; })}
      {label && <button type="button" class="seen-by" aria-expanded={open} onClick={() => setOpen(!open)}>
        {readers.length > 0 && <span class="faces">{readers.slice(-6).map((p) => <RefAvatar key={p.id} dev={dev} p={p} size={16} />)}</span>}
        <span class="truncate">{label}</span>
      </button>}
    </div>
    {open && <ul class="seen-list">{[...who].map(([id, x]) => { const at = readers.find((r) => r.id === id)?.at, said = x.marks.map((m) => `${REACTIONS[m.mark]} ${m.note || SAYS[m.mark]}`).join(", "); return <li key={id}><b>{x.name}</b><span>{[at && `read ${new Date(at).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`, said].filter(Boolean).join(" · ")}{moved.has(id) && ", then went to read something else"}</span></li>; })}</ul>}
  </div>;
}
/** Adds a reaction: the choices open in place of the button, so nothing covers the message. */
export function ReactButton(at: On) {
  const [open, setOpen] = useState(false), root = useRef<HTMLSpanElement>(null), had = reactionsOn(at.turn, at.on);
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector("button")?.focus({ preventScroll: true });
    const away = (e: Event) => { if (!root.current?.contains(e.target as Node)) setOpen(false); }, key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("pointerdown", away); document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", key, true); };
  }, [open]);
  if (!open) return <IconButton icon="smile" label="React" aria-expanded={false} onClick={() => setOpen(true)} />;
  return <span class="emotes" role="group" aria-label="React" ref={root}>{EMOTES.map((m) => { const mine = !!had.find((x) => x.mark === m)?.by.some((p) => p.id === YOU); return <button type="button" key={m} class={mine ? "mine" : ""} aria-pressed={mine} aria-label={SAYS[m]} title={SAYS[m]} onClick={() => { setOpen(false); void setReaction(at, m, !mine); }}>{REACTIONS[m]}</button>; })}</span>;
}
/** Who is in the conversation, its side threads included. An agent's face opens what can be done with it; the button at the end is about all of them. */
export function ChatParticipants({ dev, meta, onChanged }: { dev: string; meta: ThreadSummary; onChanged: () => void }) {
  const people = meta.participants ?? [], out = meta.notReading ?? [];
  if (!meta.participants && !meta.agents) return null;
  const call = async (method: string, more: object) => { try { await rpc(dev, method, { thread: meta.id, ...more }); onChanged(); } catch (e) { toast(/invalid request|unknown method/i.test((e as Error).message) ? "Update this device's daemon to choose who reads here" : (e as Error).message, true); } };
  return <div class="chat-presence" role="group" aria-label="Chat participants">
    {people.map((p) => {
      const doing = p.status === "working" ? "Working" : "Reading along", label = `${p.name} · ${doing}`;
      const face = <><RefAvatar dev={dev} p={p} size={19} /><i class={p.status} /></>;
      return p.agent || p.id === meta.deskOf ? <span class="presence-person" key={p.id} role="img" aria-label={label} title={label}>{face}</span> :
        <Menu key={p.id} start class="presence-person" face={face} label={label} title={p.name} note={`${doing}${p.why ? ` · ${p.why}` : ""}`} items={[
          { icon: "message", label: "Open DM", onClick: () => go([], { dm: p.dm ?? p.id }) },
          { icon: "x", label: "Remove from chat", hint: "until you tag it again", onClick: () => void call("chat.agentReads", { persona: p.id, on: false }) },
        ]} />;
    })}
    <Menu start class="presence-settings" icon="agent" label="Manage agents in this chat" title="Agents in this chat" note={meta.agentsOut ? "Agents are kept out of this chat." : undefined} items={[
      ...(meta.agentsOut ? [] : out.map((x): MenuItem => ({ icon: "agent", label: `Let ${x.name} back in`, hint: "or tag it to call it now", onClick: () => void call("chat.agentReads", { persona: x.id, on: true }) }))),
      meta.agentsOut ? { icon: "check", label: "Let agents in again", onClick: () => void call("chat.agentsOut", { out: false }) }
        : { icon: "x", label: "Keep all agents out", hint: "also when tagged", onClick: () => void call("chat.agentsOut", { out: true }) },
    ]} />
  </div>;
}
/** Under the latest reply while agents read along; "read this" takes its place. */
export function ReadingNow({ dev, who }: { dev: string; who: PersonaRef[] }) {
  const names = who.length > 4 ? [...who.slice(0, 3).map((p) => p.name), `${who.length - 3} more`] : who.map((p) => p.name), text = `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)} are` : `${names[0]} is`} reading`;
  return <span class="reading-now" role="status" aria-label={text} title={`${text} along. They may say something, or not.`}><span class="faces">{who.slice(0, 6).map((p) => <RefAvatar key={p.id} dev={dev} p={p} size={18} />)}</span><span class="truncate">{text}…</span></span>;
}

const vote = (dev: string, thread: string, v: 1 | 0 | -1, more: { turn?: string; how?: "tone" | "switch" } = {}) =>
  rpc<ThreadSummary>(dev, "persona.vote", { thread, vote: v, ...more }).catch((e) => { toast((e as Error).message, true); return null; });

/** Now and then, under the latest reply: one quiet line that goes away by itself with the next message. */
export function AskVoice({ dev, thread, turn }: { dev: string; thread: string; turn: Turn }) {
  const [step, setStep] = useState<"ask" | "how" | "gone">("ask"), p = turn.persona;
  if (!p?.ask || p.vote !== undefined || step === "gone") return null;
  const say = async (v: 1 | 0 | -1, how?: "tone" | "switch") => {
    setStep("gone");
    if (await vote(dev, thread, v, { turn: turn.id, ...(how ? { how } : {}) }) && v) toast(v === 1 ? `${p.name} will lean into it` : `${p.name} will tone it down`);
  };
  return <div class="persona-ask">
    <span class="faint small">{step === "ask" ? `Enjoying ${p.name}?` : "What should change?"}</span>
    {step === "ask" ? <>
      <IconButton icon="thumbs-up" label={`I like ${p.name}`} onClick={() => void say(1)} />
      <IconButton icon="thumbs-down" label={`Not really`} onClick={() => setStep("how")} />
    </> : <>
      <Button sm onClick={() => void say(-1, "tone")}>Tone it down</Button>
      </>}
    <IconButton icon="x" label="Close" onClick={() => void say(0)} />
  </div>;
}

/** Who can be called into a conversation, and those that have no session yet. Empty while agents are off. */
export function usePeople(dev: string, on: boolean): Persona[] {
  const [l, setL] = useState<Persona[]>([]);
  useEffect(() => { let alive = true; if (on) listOf(dev).then((s) => { if (alive) setL(s.settings.enabled ? s.personas.filter((p) => !p.deleted).sort((a, b) => Number(!!b.home) - Number(!!a.home)) : []); }, () => {}); else setL([]); return () => { alive = false; }; }, [dev, on]);
  return l;
}
// ---------------- keeping devices alike ----------------
type Copy = PersonaState & { dev: string };
const sent = new Set<string>();
/** Give each device what the others have that it lacks. It merges what it gets, so nothing it did meanwhile is lost. */
function share(states: Copy[]) {
  if (states.length < 2) return;
  const once = (key: string, send: () => Promise<unknown>) => { if (sent.has(key)) return; sent.add(key); send().catch(() => sent.delete(key)); };
  const settings = states.map((s) => s.settings).sort((a, b) => b.updatedAt - a.updatedAt)[0]!, everyone = states.reduce<Persona[]>((l, s) => mergePersonas(l, s.personas), []);
  for (const s of states) {
    if (s.settings.updatedAt < settings.updatedAt) once(`${s.dev}:settings:${settings.updatedAt}`, () => rpc(s.dev, "persona.settings", { settings }));
    for (const p of everyone) {
      const had = s.personas.find((x) => x.id === p.id), rev = revOf(p);
      if (had ? revOf(had) !== rev : !p.deleted) once(`${s.dev}:${p.id}:${had ? revOf(had) : ""}:${rev}`, () => rpc(s.dev, "persona.put", { persona: p }));
    }
  }
}
const SYNC_MS = 120_000;
/** While Doroko is open and in view: keeps the personalities on the online devices alike. A device where nothing changed answers with one word. */
export function usePersonaSync() {
  const devices = useLoad(async () => { const r = await api<{ id: string; online: boolean; protocol: number }[]>("/api/devices"); if (!r.ok) throw new Error("failed to load devices"); return r.data; }, [], 0, (e) => e.t === "online");
  const key = (devices.data ?? []).filter((d) => d.online && d.protocol >= PROTOCOL).map((d) => d.id).sort().join(",");
  useEffect(() => {
    const able = key.split(",").filter(Boolean), have = new Map<string, PersonaState>();
    if (able.length < 2) return;
    let alive = true, running = false, last = 0;
    const run = async () => {
      if (running || document.hidden) return;
      running = true; last = Date.now();
      const copies = await Promise.all(able.map(async (dev): Promise<Copy | null> => {
        const had = have.get(dev);
        const r = await rpc<PersonaState | { same: true }>(dev, "persona.list", had?.rev ? { rev: had.rev } : {}).catch(() => null);
        if (!r) return null;
        const s = "same" in r ? had! : r;
        if (s !== had) { have.set(dev, s); known.set(dev, { at: Date.now(), got: Promise.resolve(s) }); }
        return { dev, ...s };
      }));
      running = false;
      if (alive) share(copies.filter((c): c is Copy => !!c));
    };
    void run();
    const timer = setInterval(() => void run(), SYNC_MS), back = () => { if (!document.hidden && Date.now() - last > 30_000) void run(); };
    document.addEventListener("visibilitychange", back);
    return () => { alive = false; clearInterval(timer); document.removeEventListener("visibilitychange", back); };
  }, [key]);
}

// ---------------- the page ----------------
/** The personalities of every online device as one set. Copies that differ are brought up to date on the way. */
export function useAgentDirectory(dir: ReturnType<typeof useDirectory>, enabled = true) {
  const [got, setGot] = useState<Record<string, PersonaState | null>>({}), [n, setN] = useState(0);
  const able = enabled ? dir.devices.filter((d) => d.online && d.protocol >= PROTOCOL).map((d) => d.id) : [], key = able.join(",");
  useEffect(() => {
    let alive = true;
    for (const id of key.split(",").filter(Boolean)) listOf(id, true).then((s) => { if (alive) setGot((p) => ({ ...p, [id]: s })); }, () => { if (alive) setGot((p) => ({ ...p, [id]: p[id] ?? null })); });
    return () => { alive = false; };
  }, [key, n]);
  const states = able.flatMap((d) => got[d] ? [{ dev: d, ...got[d]! }] : []), busy = states.find((s) => s.busy)?.busy;
  const reload = () => setN((v) => v + 1);
  useEffect(() => { if (!busy) return; const t = setTimeout(reload, 4000); return () => clearTimeout(t); }, [busy, n, got]);
  const everyone = states.reduce<Persona[]>((l, s) => mergePersonas(l, s.personas), []);
  const settings = states.map((s) => s.settings).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const ready = able.length > 0 && able.every((d) => d in got);
  useEffect(() => { if (ready) share(states); }, [got, ready]);
  /** Tell every device; it counts as done when one took it. */
  const tell = async (method: string, params: Record<string, unknown>) => {
    const r = await Promise.allSettled(states.map((s) => rpc(s.dev, method, params))), bad = r.find((x) => x.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad && !r.some((x) => x.status === "fulfilled")) toast((bad.reason as Error).message, true);
    reload();
    return r.some((x) => x.status === "fulfilled");
  };
  return { able, states, nameOf: (id: string) => dir.devices.find((d) => d.id === id)?.name ?? id, everyone: everyone.filter((p) => !p.deleted), settings, ready, busy, tell, reload, loading: dir.loading || (able.length > 0 && !ready), old: dir.devices.filter((d) => d.online && d.protocol < PROTOCOL).map((d) => d.name) };
}

const fmt = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
export function PersonalitiesPage({ route }: { route: Route }) {
  usePageTitle("Agents");
  const a = useAgentDirectory(useDirectory()), [seed, setSeed] = useState(""), [failed, setFailed] = useState(""), s = a.settings;
  /** What was asked for on a device, until its newest run is another one than before. */
  const [asked, setAsked] = useState<{ dev: string; had: number; seed?: boolean } | null>(null);
  useEffect(() => {
    const on = asked && a.states.find((x) => x.dev === asked.dev), run = on && !on.busy ? on.runs[0] : undefined;
    if (!asked || !run || run.at === asked.had) return;
    setAsked(null);
    if (!run.ok) setFailed(run.error ?? "Nothing usable came back."); else if (asked.seed) { setSeed(""); toast(`${[...on!.personas].sort((x, y) => y.createdAt - x.createdAt)[0]?.name ?? "It"} joined`); }
  }, [a.states, asked]);
  const open = a.everyone.find((p) => p.id === route.q.get("id")), shown = a.everyone.find((p) => p.id === route.parts[1]), all = useDesks(a.able), able = a.states.find((x) => x.scout)?.dev;
  const set = (v: Partial<PersonaSettings>) => { if (s) void a.tell("persona.settings", { settings: { ...s, ...v, updatedAt: Math.max(Date.now(), s.updatedAt + 1) } }); };
  const start = async (method: string, params: Record<string, unknown>, dev = able) => {
    if (!dev) { toast("This needs an online device with a coding agent", true); return false; }
    try { const had = a.states.find((x) => x.dev === dev)?.runs[0]?.at ?? 0; await rpc(dev, method, params); setFailed(""); setAsked({ dev, had, seed: method === "persona.scout" }); a.reload(); return true; } catch (e) { toast((e as Error).message, true); return false; }
  };
  const runs = a.states.flatMap((x) => x.runs).filter((r) => Date.now() - r.at < 7 * 86400_000);
  const onOff = (label: string, on: boolean, change: (v: boolean) => void, hint: string) => <Button sm aria-pressed={on} class={on ? "btn-on" : ""} title={hint} onClick={() => change(!on)}>{label}: {on ? "on" : "off"}</Button>;
  const list = [...a.everyone].sort((x, y) => Number(!!x.rested) - Number(!!y.rested) || (y.likes - y.dislikes) - (x.likes - x.dislikes) || y.uses - x.uses || y.updatedAt - x.updatedAt);
  const detail = open && <Detail key={open.id} p={open} devs={a.states.map((x) => x.dev)} busy={!!a.busy || !able || !s?.enabled} onClose={() => go(route.parts)} onSave={async (p) => { await a.tell("persona.put", { persona: p }); }} onSaved={a.reload} onDelete={async () => { await a.tell("persona.delete", { id: open.id }); go(["personalities"]); }}
    onGrow={(how) => void start("persona.develop", { id: open.id, how })} />;
  if (shown && s?.enabled) return <><AgentPage key={shown.id} p={shown} desk={all.desks.find((d) => d.id === shown.id)} devices={a.able.map((id) => ({ id, name: a.nameOf(id) }))} nameOf={a.nameOf} onChange={() => { all.reload(); a.reload(); }} onProfile={() => go(route.parts, { id: shown.id })} />{detail}</>;
  return <main class="page persona-page">
    <Header title="Agents" />
    {a.old.length > 0 && <Notice tone="warn">Update {a.old.join(", ")} to use agents there.</Notice>}
    {a.loading ? <Spinner /> : !s ? <Empty icon="smile" title="No device to ask">Agents live on your devices. Bring one online that runs the current version.</Empty> : <>
      <Card class="persona-bar">
        <div class="persona-bar-main"><div><div class="card-title">Agents</div><div class="faint small">Characters with one lasting memory. Start one, then call it into any chat with @. They think and talk; helpers do the work.</div></div>
          <Button sm aria-label="Agents" aria-pressed={s.enabled} class={s.enabled ? "btn-on" : ""} onClick={() => set({ enabled: !s.enabled })}>{s.enabled ? "On" : "Off"}</Button></div>
        {s.enabled && <div class="persona-opts">
          {onOff("Keep improving", s.grow ?? true, (grow) => set({ grow }), "An agent learns from its chats what suits you and the work: when it notices something, and every 15 replies. Each time counts as a background run.")}
          <Segmented label="Background runs a day" value={String(s.perDay)} options={[...new Set(["0", "1", "3", "10", String(s.perDay)])].sort((x, y) => Number(x) - Number(y)).map((n) => [n, n === "0" ? "None" : n] as [string, string])} onChange={(n) => set({ perDay: Number(n) })} />
          <span class="faint small">background runs a day · this week {runs.length}, {fmt(runs.reduce((n, r) => n + r.tokens, 0))} tokens{runs.some((r) => r.cost) ? ` ($${runs.reduce((n, r) => n + r.cost, 0).toFixed(2)})` : ""}{runs[0]?.model ? ` · ${runs[0].model}` : ""}</span>
          <span class="faint small">Each agent has a home folder where it works on files and runs commands. It is told to stay in there and leave everything else to helpers, but no sandbox holds it there: it can reach whatever you can on this device. Agents can search the web and read your chats, which goes to the model they run on; keep them out of a chat in its menu.</span>
        </div>}
      </Card>
      {s.enabled && <div class="persona-new"><Button icon="search" onClick={() => go(["personalities"], { browse: "1" })}>Browse characters</Button><Button icon="plus" primary disabled={!able} onClick={() => go(["personalities"], { new: "1" })}>New agent</Button></div>}
      {failed && <Notice tone="warn">{failed}{seed && " Your description is still in the form."}</Notice>}
      {s.enabled && able && route.q.get("new") && <Create devices={a.states.filter((x) => x.scout).map((x) => ({ id: x.dev, name: a.nameOf(x.dev) }))} busy={a.states.filter((x) => x.busy).map((x) => x.dev)} seed={seed} setSeed={setSeed} onClose={() => go(["personalities"])}
        onMake={async (dev, engine) => { if (await start("persona.scout", { wish: seed.trim(), ...engine }, dev)) go(["personalities"]); }} />}
      {s.enabled && route.q.get("browse") && <Market have={a.everyone} onClose={() => go(["personalities"])} onAdd={async (r) => {
        const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, "0")).join(""), persona = cleanPersona(fromReady(r, id));
        if (persona && await a.tell("persona.put", { persona })) { toast(`${r.name} joined. Start a session to talk.`); go(["personalities", id]); }
      }} />}
      {s.enabled && !able && <Notice>New ones are made by a coding agent, which no online device has.</Notice>}
      {a.busy && <p class="faint small" role="status">Working in the background: {a.busy.toLowerCase()}. This can take a minute.</p>}
      {!list.length ? <Empty icon="smile" title="Nobody here yet">{s.enabled ? "Pick a ready-made character or describe your own, then start its session." : "Turn it on, then pick or describe your first one."}</Empty>
        : <div class="persona-grid">{list.map((p) => <a key={p.id} class={"persona-card" + (p.rested ? " rested" : "")} href={href(["personalities", p.id])}>
          <Avatar p={p} svg={p.avatar} size={44} />
          <span class="persona-card-text"><b class="truncate">{p.name}</b><span class="faint small truncate">{p.from || "A way of speaking"}</span>
            {(() => { const d = all.desks.find((x) => x.id === p.id), st = stateOf(d); return <span class={"small truncate " + (st.tone === "ok" ? "live-text" : st.tone === "warn" ? "warn-text" : "faint")}>{d ? `${st.text} · ${a.nameOf(d.dev)}` : p.home ? `On ${p.home.name}` : st.text}</span>; })()}
            <span class="persona-meta faint xs"><span class="truncate">{p.field}</span>{p.likes > 0 && <span><Icon name="thumbs-up" size={11} /> {p.likes}</span>}{p.dislikes > 0 && <span><Icon name="thumbs-down" size={11} /> {p.dislikes}</span>}<span>Lv {p.level}</span>{p.rested && <span>resting</span>}</span></span>
        </a>)}</div>}
      {detail}
    </>}
  </main>;
}

/** Ready-made characters to pick from: shelves, a search, and a closer look before one is added. */
function Market({ have, onAdd, onClose }: { have: Persona[]; onAdd: (r: Ready) => Promise<void>; onClose: () => void }) {
  const [shelf, setShelf] = useState<Shelf | "all">("all"), [q, setQ] = useState(""), [look, setLook] = useState<Ready>(), [busy, setBusy] = useState(false);
  const there = (r: Ready) => have.find((p) => p.name === r.name), found = browse(shelf, q), mine = look && there(look);
  if (look) return <Sheet key={look.name} title={look.name} onClose={onClose} big scrollable><div class="stack">
    <div><Button sm icon="chevron-left" onClick={() => setLook(undefined)}>All characters</Button></div>
    <div class="persona-hero"><Avatar p={look} size={56} /><div class="persona-who"><div>{look.from}</div><div class="faint small">Good at {look.field}</div></div></div>
    <blockquote class="market-hello">{look.hello}</blockquote>
    <div><div class="card-title">Personality</div><p class="small">{look.voice}</p></div>
    <div><div class="card-title">Habits</div><ul class="market-list small">{look.quirks.map((x) => <li key={x}>{x}</li>)}</ul></div>
    <div><div class="card-title">Own skill: {look.skill.title}</div><p class="faint small">For {look.skill.when}</p><ol class="market-list small">{look.skill.text.split("\n").map((x) => <li key={x}>{x.replace(/^\d+\. /, "")}</li>)}</ol></div>
    <p class="faint small">It also gets the skills every agent has: getting to know you, caring, other agents, play, notes, chats, reminders and work through helpers. You can change everything about it later.</p>
    {mine ? <a class="btn btn-block" href={href(["personalities", mine.id])}>You already have {look.name}: open</a>
      : <Button block primary icon="plus" disabled={busy} onClick={() => { setBusy(true); void onAdd(look).finally(() => setBusy(false)); }}>{busy ? "Adding…" : `Add ${look.name}`}</Button>}
  </div></Sheet>;
  return <Sheet title="Browse characters" onClose={onClose} big scrollable><div class="stack">
    <p class="faint small">None of them is yours until you add it. Adding is free: it only uses your model once you talk to it.</p>
    <div class="market-find"><input type="search" value={q} placeholder="Name, series or work, like security" aria-label="Search characters" onInput={(e) => setQ(e.currentTarget.value)} />
      <Select label="Shelf" value={shelf} onChange={(v) => setShelf(v as Shelf | "all")} options={[{ value: "all", label: "All shelves" }, ...SHELVES.map(([value, label]) => ({ value, label }))]} /></div>
    {!found.length && <Empty icon="search" title="Nobody fits that">Try another word, or describe your own with New agent.</Empty>}
    {SHELVES.map(([id, label]) => { const on = found.filter((r) => r.shelf === id); return on.length > 0 && <section key={id}><div class="card-title">{label}</div>
      <div class="persona-grid">{on.map((r) => <button type="button" key={r.name} class="persona-card" onClick={() => setLook(r)}><Avatar p={r} size={44} />
        <span class="persona-card-text"><b class="truncate">{r.name}</b><span class="faint small truncate">{r.from}</span><span class="persona-meta faint xs"><span class="truncate">{r.field}</span>{there(r) && <span class="live-text"><Icon name="check" size={11} /> Added</span>}</span></span></button>)}</div></section>; })}
  </div></Sheet>;
}

/** Make one from a description, on the device, agent and model of choice. */
function Create({ devices, busy, seed, setSeed, onClose, onMake }: { devices: { id: string; name: string }[]; busy: string[]; seed: string; setSeed: (v: string) => void; onClose: () => void; onMake: (dev: string, engine: { agent: string; model?: string }) => Promise<void> }) {
  const [picked, setPicked] = useState(""), dev = devices.some((d) => d.id === picked) ? picked : devices[0]?.id ?? "", [sending, setSending] = useState(false);
  const agents = useLoad<AgentInfo[]>(() => dev ? rpc(dev, "agents.detect") : Promise.resolve([]), [dev]), installed = (agents.data ?? []).filter((a) => a.installed && a.sessions !== false);
  const choice = useAgentChoice(dev, installed), ready = !!seed.trim() && !!choice.sel && !busy.includes(dev) && !sending;
  const make = async () => { setSending(true); await onMake(dev, { agent: choice.sel, ...(choice.options.model ? { model: choice.options.model } : {}) }); setSending(false); };
  return <Sheet title="New agent" onClose={onClose} scrollable><form class="stack" onSubmit={(e) => { e.preventDefault(); if (ready) void make(); }}>
    <Field label="Describe it" id="p-seed" hint="Who it is, how it talks, what it cares about, what work it is for. A name too, if you have one. Real people and characters only lend their traits.">
      <textarea id="p-seed" rows={6} maxLength={PERSONA.seed} value={seed} placeholder="A retired lighthouse keeper who reviews code like weather reports. Dry, patient, hates clever one-liners. For backend work." onInput={(e) => setSeed(e.currentTarget.value)} />
    </Field>
    {devices.length > 1 && <Field label="Made on" id="p-dev"><Select id="p-dev" value={dev} onChange={setPicked} options={devices.map((d) => ({ value: d.id, label: d.name }))} /></Field>}
    {agents.loading ? <Spinner /> : installed.length ? <AgentPicker choice={choice} installed={installed} noEffort /> : <Notice tone="warn">{agents.error || "No coding agent on this device."}</Notice>}
    <Button type="submit" block primary disabled={!ready}>{busy.includes(dev) ? "Busy with another one…" : "Create"}</Button>
    <p class="faint small">One background run, outside your daily limit. It takes about a minute.</p>
  </form></Sheet>;
}
/** An agent's profile, opened from outside the Agents page. */
export function ProfileSheet({ p, dir, onClose, onDeleted }: { p: Persona; dir: ReturnType<typeof useAgentDirectory>; onClose: () => void; onDeleted: () => void }) {
  const able = dir.states.find((x) => x.scout)?.dev;
  const grow = async (how: "deepen" | "portrait") => {
    if (!able) return;
    try { await rpc(able, "persona.develop", { id: p.id, how }); toast("Working on it in the background"); dir.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  return <Detail key={p.id} p={p} devs={dir.states.map((x) => x.dev)} busy={!!dir.busy || !able || !dir.settings?.enabled} onClose={onClose} onSave={async (next) => { await dir.tell("persona.put", { persona: next }); }} onSaved={dir.reload}
    onDelete={async () => { await dir.tell("persona.delete", { id: p.id }); onDeleted(); }} onGrow={(how) => void grow(how)} />;
}
/** The same popup from anywhere an agent is shown: what it needs is only loaded once it opens. */
export function ProfileOf({ who, onClose }: { who: PersonaRef; onClose: () => void }) {
  const dir = useAgentDirectory(useDirectory()), p = dir.everyone.find((x) => x.id === who.id);
  if (p) return <ProfileSheet p={p} dir={dir} onClose={onClose} onDeleted={onClose} />;
  return <Sheet title={who.name} onClose={onClose}>{dir.loading || !dir.able.length ? <Spinner /> : <p class="small">This agent is not on any device that is online. It may have been deleted.</p>}</Sheet>;
}
/** Its files are its profile: the person edits them like any other, and the character file changes who it is. Without a folder at hand, that file is made from what this device knows. */
function Files({ p, devs, onSave, onSaved }: { p: Persona; devs: string[]; onSave: (v: Partial<Persona>) => Promise<void>; onSaved: () => void }) {
  const { desks, ready } = useDesks(devs), at = desks.find((d) => d.id === p.id);
  if (at) return <RoomFiles dev={at.dev} device={p.home?.name ?? "its device"} persona={p.id} name={p.name} first={CHARACTER} check={(path, text) => { if (path === CHARACTER) characterEdit(p, text); }} onSaved={onSaved} />;
  if (!ready) return <Spinner />;
  return <>
    <p class="faint small">{p.home ? `Its other files are on ${p.home.name}, which is not reachable now.` : "It gets a folder of its own, with this file in it, when you start its session."}</p>
    <TextFile key={p.updatedAt} md text={characterText(p)} onSave={async (text) => { const v = characterEdit(p, text); if (Object.keys(v).length) await onSave(v); }} />
    {!!p.lessons?.length && <TextFile md text={`# What it has learned\n\n${p.lessons.map((l) => `- ${l.topic}: ${l.text}`).join("\n")}`} />}
  </>;
}
function Detail({ p, devs, busy, onClose, onSave, onSaved, onDelete, onGrow }: { p: Persona; devs: string[]; busy: boolean; onClose: () => void; onSave: (p: Persona) => Promise<void>; onSaved: () => void; onDelete: () => void; onGrow: (how: "deepen" | "portrait") => void }) {
  const save = async (v: Partial<Persona>, what: PersonaEvent["what"] = "edited", text?: string) => {
    const next = cleanPersona(revised(p, v, what, text, Math.max(Date.now(), p.updatedAt + 1)));
    if (!next) throw new Error("It needs a name and a voice");
    await onSave(next);
  };
  return <Sheet title={p.name} onClose={onClose} big scrollable>
    <div class="persona-hero"><Avatar p={p} svg={p.avatar} size={48} /><div class="persona-who">
      <div class="truncate">{p.from || "A way of speaking"}</div><div class="faint small">{p.field || "Any work"} · {p.uses} {p.uses === 1 ? "reply" : "replies"} · level {p.level}</div>
      {(p.likes > 0 || p.dislikes > 0 || p.rested) && <div class="persona-opts">{p.likes > 0 && <Badge tone="ok">{p.likes} liked</Badge>}{p.dislikes > 0 && <Badge>{p.dislikes} not</Badge>}{p.rested && <Badge tone="warn">Resting</Badge>}</div>}
    </div>
      <Menu label="Profile options" title={p.name} items={[
        !busy && { icon: "arrow-up", label: "Develop further", hint: "a background run", onClick: () => onGrow("deepen") },
        !busy && { icon: "image", label: p.avatar ? "New portrait" : "Draw a portrait", hint: "a background run", onClick: () => onGrow("portrait") },
        { icon: "power", label: p.rested ? "Bring back" : "Let it rest", onClick: () => void (p.rested ? save({ rested: undefined }, "woken") : save({ rested: true }, "rested")) },
        { icon: "trash", label: "Delete", danger: true, onClick: () => { if (confirm(`Delete ${p.name}? This removes it from your devices, with the files it kept for itself.`)) onDelete(); } },
      ]} /></div>
    <Files p={p} devs={devs} onSave={(v) => save(v, "edited", "You edited its character")} onSaved={onSaved} />
  </Sheet>;
}
