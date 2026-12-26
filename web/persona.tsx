import { useEffect, useState } from "preact/hooks";
import type { ThreadSummary, Turn } from "../shared/agentchat.ts";
import { PERSONA, cleanPersona, mergePersonas, revised, revOf, type Persona, type PersonaEvent, type PersonaRef, type PersonaSettings, type PersonaState } from "../shared/persona.ts";
import { LESSON_LABEL, rankOf, sureness, type Lesson } from "../shared/lessons.ts";
import { api, rpc, toast, useLoad } from "./api.ts";
import { type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { useDirectory } from "./calendar/directory.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { usePageTitle } from "./prefs.ts";
import { go, href, type Route } from "./router.ts";
import { Badge, Button, Card, Empty, Field, Header, IconButton, Notice, Segmented, Select, Sheet, Spinner } from "./ui.tsx";

const PROTOCOL = 36;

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
function RefAvatar({ dev, p, size }: { dev: string; p: PersonaRef; size?: number }) {
  const [now, setNow] = useState<Persona>();
  useEffect(() => {
    let alive = true;
    const find = (s: PersonaState) => s.personas.find((x) => x.id === p.id);
    // an older reply names an older version: only a copy older than what is asked for is fetched again, and not over and over
    listOf(dev).then((s) => { const had = find(s); return (had?.updatedAt ?? 0) >= p.v || Date.now() - (known.get(dev)?.at ?? 0) < 5000 ? had : listOf(dev, true).then(find); })
      .then((x) => { if (alive) setNow(x); }, () => {});
    return () => { alive = false; };
  }, [dev, p.id, p.v]);
  return <Avatar p={now ?? p} svg={now?.avatar} size={size} />;
}

// ---------------- in a conversation ----------------
/** The look of a text conversation, as far as the voice has settled in (styles/persona.css). */
export const textingLook = (meta?: ThreadSummary | null) => { const v = meta?.voice; return { "--close": String(v?.persona ? v.close ?? 0 : 0), "--hue": String(v?.persona?.hue ?? 220) }; };
/** Who is speaking, above a reply. */
export const SpokenBy = ({ dev, p, first }: { dev: string; p: PersonaRef; /** It wrote by itself: when. */ first?: string }) => <div class="persona-by"><RefAvatar dev={dev} p={p} size={18} /><span>{p.name}</span>{first && <span class="faint xs">out of the blue · {first}</span>}</div>;

const vote = (dev: string, thread: string, v: 1 | 0 | -1, more: { turn?: string; how?: "tone" | "switch" } = {}) =>
  rpc<ThreadSummary>(dev, "persona.vote", { thread, vote: v, ...more }).catch((e) => { toast((e as Error).message, true); return null; });

/** Now and then, under the latest reply: one quiet line that goes away by itself with the next message. */
export function AskVoice({ dev, thread, turn }: { dev: string; thread: string; turn: Turn }) {
  const [step, setStep] = useState<"ask" | "how" | "gone">("ask"), p = turn.persona;
  if (!p?.ask || p.vote !== undefined || step === "gone") return null;
  const say = async (v: 1 | 0 | -1, how?: "tone" | "switch") => {
    setStep("gone");
    if (await vote(dev, thread, v, { turn: turn.id, ...(how ? { how } : {}) }) && v) toast(v === 1 ? `${p.name} will lean into it` : how === "tone" ? `${p.name} will tone it down` : "Trying someone else from the next message");
  };
  return <div class="persona-ask">
    <span class="faint small">{step === "ask" ? `Enjoying ${p.name}?` : "What should change?"}</span>
    {step === "ask" ? <>
      <IconButton icon="thumbs-up" label={`I like ${p.name}`} onClick={() => void say(1)} />
      <IconButton icon="thumbs-down" label={`Not really`} onClick={() => setStep("how")} />
    </> : <>
      <Button sm onClick={() => void say(-1, "tone")}>Tone it down</Button>
      <Button sm onClick={() => void say(-1, "switch")}>Someone else</Button>
    </>}
    <IconButton icon="x" label="Close" onClick={() => void say(0)} />
  </div>;
}

/** In the conversation's header while personalities are on: who is speaking, and a place to change that. */
/** Who can be tagged in a conversation. Empty while personalities are off. */
export function usePeople(dev: string, on: boolean): Persona[] {
  const [l, setL] = useState<Persona[]>([]);
  useEffect(() => { let alive = true; if (on) listOf(dev).then((s) => { if (alive) setL(s.settings.enabled ? s.personas.filter((p) => !p.deleted) : []); }, () => {}); else setL([]); return () => { alive = false; }; }, [dev, on]);
  return l;
}
export function PersonaChip({ dev, meta, onChange }: { dev: string; meta: ThreadSummary; onChange: () => void }) {
  const [open, setOpen] = useState(false), p = meta.voice?.persona;
  if (!meta.voice) return null;
  return <>
    <button type="button" class="ctx-btn persona-chip" onClick={() => setOpen(true)} title={p ? `Personality: ${p.name}` : "Personality"} aria-label={p ? `Personality: ${p.name}` : "Choose a personality"}>
      {p ? <RefAvatar dev={dev} p={p} size={20} /> : <Icon name="smile" size={16} />}
    </button>
    {open && <Picker dev={dev} meta={meta} onClose={() => setOpen(false)} onChange={onChange} />}
  </>;
}
function Picker({ dev, meta, onClose, onChange }: { dev: string; meta: ThreadSummary; onClose: () => void; onChange: () => void }) {
  const [state, setState] = useState<PersonaState | null>(null), [err, setErr] = useState("");
  useEffect(() => { listOf(dev, true).then(setState, (e) => setErr((e as Error).message)); }, [dev]);
  const now = meta.voice?.persona, by = meta.voice?.by;
  const choose = async (id: string, name: string) => {
    try { await rpc(dev, "persona.choose", { thread: meta.id, id }); toast(`${name} from the next message`); onChange(); onClose(); } catch (e) { toast((e as Error).message, true); }
  };
  const say = async (v: 1 | -1, how?: "tone" | "switch") => { if (await vote(dev, meta.id, v, how ? { how } : {})) { onChange(); onClose(); } };
  const row = (id: string, name: string, sub: string, on: boolean, mark: preact.ComponentChildren) => <button type="button" key={id} class={"persona-row" + (on ? " on" : "")} aria-pressed={on} onClick={() => void choose(id, name)}>
    {mark}<span class="persona-row-text"><b class="truncate">{name}</b><span class="faint small truncate">{sub}</span></span>{on && <Icon name="check" size={16} />}
  </button>;
  const list = (state?.personas ?? []).filter((p) => !p.deleted).sort((a, b) => Number(!!a.rested) - Number(!!b.rested) || b.likes - a.likes || b.uses - a.uses);
  return <Sheet title="Personality" onClose={onClose} scrollable>
    {now && <div class="persona-now"><span class="small">{now.name}</span>
      <Button sm icon="thumbs-up" onClick={() => void say(1)}>More of this</Button><Button sm onClick={() => void say(-1, "tone")}>Tone it down</Button><Button sm onClick={() => void say(-1, "switch")}>Someone else</Button></div>}
    {err && <Notice tone="danger">{err}</Notice>}
    <div class="persona-rows">
      {row("auto", "Automatic", "Fits the work, and learns what you like", by === "auto", <span class="persona-av persona-av-icon"><Icon name="refresh" size={16} /></span>)}
      {row("none", "None", "Plain answers in this chat", by === "you" && !now, <span class="persona-av persona-av-icon"><Icon name="minus" size={16} /></span>)}
      {!state && !err && <Spinner />}
      {list.map((p) => row(p.id, p.name, p.from || p.field, by === "you" && now?.id === p.id, <Avatar p={p} svg={p.avatar} size={28} />))}
    </div>
    <a class="small" href={href(["personalities"])}>All personalities and settings</a>
  </Sheet>;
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
function useAll() {
  const dir = useDirectory(), [got, setGot] = useState<Record<string, PersonaState | null>>({}), [n, setN] = useState(0);
  const able = dir.devices.filter((d) => d.online && d.protocol >= PROTOCOL).map((d) => d.id), key = able.join(",");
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
  };
  return { able, states, nameOf: (id: string) => dir.devices.find((d) => d.id === id)?.name ?? id, everyone: everyone.filter((p) => !p.deleted), settings, ready, busy, tell, reload, loading: dir.loading || (able.length > 0 && !ready), old: dir.devices.filter((d) => d.online && d.protocol < PROTOCOL).map((d) => d.name) };
}

const fmt = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
const STRENGTH = { 1: "A hint", 2: "Clear", 3: "Full" } as const;
const WHAT: Record<PersonaEvent["what"], [IconName, string]> = {
  made: ["plus", "Joined"], liked: ["thumbs-up", "You liked it"], disliked: ["thumbs-down", "You asked for someone else"], deeper: ["arrow-up", "Grew"], learned: ["arrow-up", "Learned from a chat"], toned: ["minus", "Toned down"],
  edited: ["pencil", "Changed"], portrait: ["image", "New portrait"], rested: ["minus", "Put to rest"], woken: ["refresh", "Back again"], moment: ["message", "Shared moment"],
};

export function PersonalitiesPage({ route }: { route: Route }) {
  usePageTitle("Personalities");
  const a = useAll(), [seed, setSeed] = useState(""), [failed, setFailed] = useState(""), s = a.settings;
  /** What was asked for on a device, until its newest run is another one than before. */
  const [asked, setAsked] = useState<{ dev: string; had: number; seed?: boolean } | null>(null);
  useEffect(() => {
    const on = asked && a.states.find((x) => x.dev === asked.dev), run = on && !on.busy ? on.runs[0] : undefined;
    if (!asked || !run || run.at === asked.had) return;
    setAsked(null);
    if (!run.ok) setFailed(run.error ?? "Nothing usable came back."); else if (asked.seed) { setSeed(""); toast(`${[...on!.personas].sort((x, y) => y.createdAt - x.createdAt)[0]?.name ?? "It"} joined`); }
  }, [a.states, asked]);
  const open = a.everyone.find((p) => p.id === route.q.get("id")), able = a.states.find((x) => x.scout)?.dev;
  const set = (v: Partial<PersonaSettings>) => { if (s) void a.tell("persona.settings", { settings: { ...s, ...v, updatedAt: Math.max(Date.now(), s.updatedAt + 1) } }); };
  const start = async (method: string, params: Record<string, unknown>, dev = able) => {
    if (!dev) { toast("This needs an online device with a coding agent", true); return false; }
    try { const had = a.states.find((x) => x.dev === dev)?.runs[0]?.at ?? 0; await rpc(dev, method, params); setFailed(""); setAsked({ dev, had, seed: method === "persona.scout" }); a.reload(); return true; } catch (e) { toast((e as Error).message, true); return false; }
  };
  const runs = a.states.flatMap((x) => x.runs).filter((r) => Date.now() - r.at < 7 * 86400_000);
  const onOff = (label: string, on: boolean, change: (v: boolean) => void, hint: string) => <Button sm aria-pressed={on} class={on ? "btn-on" : ""} title={hint} onClick={() => change(!on)}>{label}: {on ? "on" : "off"}</Button>;
  const list = [...a.everyone].sort((x, y) => Number(!!x.rested) - Number(!!y.rested) || (y.likes - y.dislikes) - (x.likes - x.dislikes) || y.uses - x.uses || y.updatedAt - x.updatedAt);
  return <main class="page persona-page">
    <Header title="Personalities" />
    {a.old.length > 0 && <Notice tone="warn">Update {a.old.join(", ")} to use personalities there.</Notice>}
    {a.loading ? <Spinner /> : !s ? <Empty icon="smile" title="No device to ask">Personalities live on your devices. Bring one online that runs the current version.</Empty> : <>
      <Card class="persona-bar">
        <div class="persona-bar-main"><div><div class="card-title">Personalities</div><div class="faint small">Your agents pick up a voice that suits the work: a character, or a way of speaking. Only the tone changes, never the work.</div></div>
          <Button sm aria-label="Personalities" aria-pressed={s.enabled} class={s.enabled ? "btn-on" : ""} onClick={() => set({ enabled: !s.enabled })}>{s.enabled ? "On" : "Off"}</Button></div>
        {s.enabled && <div class="persona-opts">
          {onOff("Pick for me", s.auto, (auto) => set({ auto }), "Choose one that fits each conversation. Off: only the ones you choose.")}
          {onOff("Web research", s.research, (research) => set({ research }), "Look up what people in a field enjoy. Searches only see the general field, never your chats.")}
          {onOff("Keep improving", s.grow ?? true, (grow) => set({ grow }), "Your agent notices when the voice could suit you or the work better, and has it learn from the chat; it also checks in by itself every 15 replies. Each time counts as a background run.")}
          {onOff("Texting look", s.texting ?? true, (texting) => set({ texting }), "As one settles into a chat, it slowly starts to look like texting them.")}
          <Segmented label="New ideas a day" value={String(s.perDay)} options={[...new Set(["0", "1", "3", "10", String(s.perDay)])].sort((x, y) => Number(x) - Number(y)).map((n) => [n, n === "0" ? "None" : n] as [string, string])} onChange={(n) => set({ perDay: Number(n) })} />
          <span class="faint small">background runs a day · this week {runs.length}, {fmt(runs.reduce((n, r) => n + r.tokens, 0))} tokens{runs.some((r) => r.cost) ? ` ($${runs.reduce((n, r) => n + r.cost, 0).toFixed(2)})` : ""}{runs[0]?.model ? ` · ${runs[0].model}` : ""}</span>
          <span class="faint small">Background agents use the same agent and model as the chat. They can read it and its side threads, and change nothing. The one that searches the web never sees them.</span>
        </div>}
      </Card>
      {s.enabled && <div class="persona-new"><Button icon="plus" primary disabled={!able} onClick={() => go(["personalities"], { new: "1" })}>New personality</Button></div>}
      {failed && <Notice tone="warn">{failed}{seed && " Your description is still in the form."}</Notice>}
      {s.enabled && able && route.q.get("new") && <Create devices={a.states.filter((x) => x.scout).map((x) => ({ id: x.dev, name: a.nameOf(x.dev) }))} busy={a.states.filter((x) => x.busy).map((x) => x.dev)} seed={seed} setSeed={setSeed} onClose={() => go(["personalities"])}
        onMake={async (dev, engine) => { if (await start("persona.scout", { wish: seed.trim(), ...engine }, dev)) go(["personalities"]); }} />}
      {s.enabled && !able && <Notice>New ones are made by a coding agent, which no online device has.</Notice>}
      {a.busy && <p class="faint small" role="status">Working in the background: {a.busy.toLowerCase()}. This can take a minute.</p>}
      {!list.length ? <Empty icon="smile" title="Nobody here yet">{s.enabled ? "After a couple of messages in a chat, one that suits the work shows up here. Or make one above." : "Turn it on, and one that suits your work shows up after a couple of messages."}</Empty>
        : <div class="persona-grid">{list.map((p) => <a key={p.id} class={"persona-card" + (p.rested ? " rested" : "")} href={href(["personalities"], { id: p.id })}>
          <Avatar p={p} svg={p.avatar} size={44} />
          <span class="persona-card-text"><b class="truncate">{p.name}</b><span class="faint small truncate">{p.from || "A way of speaking"}</span>
            <span class="persona-meta faint xs"><span class="truncate">{p.field}</span>{p.likes > 0 && <span><Icon name="thumbs-up" size={11} /> {p.likes}</span>}{p.dislikes > 0 && <span><Icon name="thumbs-down" size={11} /> {p.dislikes}</span>}<span>Lv {p.level}</span>{p.rested && <span>resting</span>}</span></span>
        </a>)}</div>}
      {open && <Detail key={open.id} p={open} busy={!!a.busy || !able || !s.enabled} onClose={() => go(["personalities"])} onSave={(p) => a.tell("persona.put", { persona: p })} onDelete={async () => { await a.tell("persona.delete", { id: open.id }); go(["personalities"]); }}
        onGrow={(how) => void start("persona.develop", { id: open.id, how })} />}
    </>}
  </main>;
}

/** Its colour: the slider shows it at once, and it is kept when let go. */
function Colour({ p, onPick }: { p: Persona; onPick: (hue: number) => void }) {
  const [hue, setHue] = useState(p.hue);
  return <div class="persona-set" style={{ "--hue": String(hue) }}><div><b>Colour</b><span class="persona-swatch small">How your messages look</span></div>
    <input type="range" class="hue" min={0} max={359} value={hue} aria-label="Colour" onInput={(e) => setHue(Number(e.currentTarget.value))} onChange={(e) => { const v = Number(e.currentTarget.value); if (v !== p.hue) onPick(v); }} /></div>;
}
/** Make one from a description, on the device, agent and model of choice. */
function Create({ devices, busy, seed, setSeed, onClose, onMake }: { devices: { id: string; name: string }[]; busy: string[]; seed: string; setSeed: (v: string) => void; onClose: () => void; onMake: (dev: string, engine: { agent: string; model?: string }) => Promise<void> }) {
  const [picked, setPicked] = useState(""), dev = devices.some((d) => d.id === picked) ? picked : devices[0]?.id ?? "", [sending, setSending] = useState(false);
  const agents = useLoad<AgentInfo[]>(() => dev ? rpc(dev, "agents.detect") : Promise.resolve([]), [dev]), installed = (agents.data ?? []).filter((a) => a.installed && a.sessions !== false);
  const choice = useAgentChoice(dev, installed), ready = !!seed.trim() && !!choice.sel && !busy.includes(dev) && !sending;
  const make = async () => { setSending(true); await onMake(dev, { agent: choice.sel, ...(choice.options.model ? { model: choice.options.model } : {}) }); setSending(false); };
  return <Sheet title="New personality" onClose={onClose} scrollable><form class="stack" onSubmit={(e) => { e.preventDefault(); if (ready) void make(); }}>
    <Field label="Describe it" id="p-seed" hint="Who it is, how it talks, what it cares about, what work it is for. A name too, if you have one. Real people and characters only lend their traits.">
      <textarea id="p-seed" rows={6} maxLength={PERSONA.seed} value={seed} placeholder="A retired lighthouse keeper who reviews code like weather reports. Dry, patient, hates clever one-liners. For backend work." onInput={(e) => setSeed(e.currentTarget.value)} />
    </Field>
    {devices.length > 1 && <Field label="Made on" id="p-dev"><Select id="p-dev" value={dev} onChange={setPicked} options={devices.map((d) => ({ value: d.id, label: d.name }))} /></Field>}
    {agents.loading ? <Spinner /> : installed.length ? <AgentPicker choice={choice} installed={installed} noEffort /> : <Notice tone="warn">{agents.error || "No coding agent on this device."}</Notice>}
    <Button type="submit" block primary disabled={!ready}>{busy.includes(dev) ? "Busy with another one…" : "Create"}</Button>
    <p class="faint small">One background run, outside your daily limit. It takes about a minute.</p>
  </form></Sheet>;
}
/** What it learned. The person has the last word: a note they remove stays gone. */
function Knows({ p, onSave }: { p: Persona; onSave: (v: Partial<Persona>, text: string) => void }) {
  const [all, setAll] = useState(false), list = p.lessons ?? [], rank = rankOf(list), FEW = 5;
  const drop = (l: Lesson) => onSave({ lessons: list.filter((x) => x !== l), dropped: [l.id, ...(p.dropped ?? [])] }, "A note was removed");
  return <><div class="persona-rank"><h3>What it knows</h3><span class="faint small">{rank.name}</span><progress max={1} value={rank.part} aria-label="Way to the next rank" /></div>
    {!list.length ? <p class="faint small">Nothing yet. It takes notes on the subject, how you like things and what it thinks, and gets surer each day one proves true again.</p> : <ul class="persona-notes">
      {(all ? list : list.slice(0, FEW)).map((l) => <li key={l.id}><div><span>{l.text}</span><span class="faint xs">{LESSON_LABEL[l.kind]} · {l.topic} · {sureness(l)}</span></div>
        {l.seen < 4 && <IconButton icon="thumbs-up" label="That is right: be sure of it" onClick={() => onSave({ lessons: list.map((x) => x === l ? { ...l, seen: 4, at: Math.max(Date.now(), l.at + 1) } : x) }, "You confirmed a note")} />}
        <IconButton icon="x" label="That is wrong: remove it" onClick={() => drop(l)} /></li>)}</ul>}
    {list.length > FEW && <Button sm onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${list.length}`}</Button>}</>;
}
function Detail({ p, busy, onClose, onSave, onDelete, onGrow }: { p: Persona; busy: boolean; onClose: () => void; onSave: (p: Persona) => Promise<void>; onDelete: () => void; onGrow: (how: "deepen" | "portrait") => void }) {
  const [edit, setEdit] = useState<{ name: string; voice: string; quirks: string; work: string } | null>(null), [skill, setSkill] = useState(false);
  const save = (v: Partial<Persona>, what: PersonaEvent["what"] = "edited", text?: string) => {
    const next = cleanPersona(revised(p, v, what, text, Math.max(Date.now(), p.updatedAt + 1)));
    if (!next) { toast("It needs a name and a voice", true); return; }
    void onSave(next); setEdit(null);
  };
  const input = (k: "name" | "voice" | "quirks" | "work", label: string, rows: number, hint?: string) => <Field label={label} id={"p-" + k} hint={hint}><textarea id={"p-" + k} rows={rows} value={edit![k]} onInput={(e) => setEdit({ ...edit!, [k]: e.currentTarget.value })} /></Field>;
  return <Sheet title={p.name} onClose={onClose} large scrollable>
    <div class="persona-hero"><Avatar p={p} svg={p.avatar} size={84} /><div>
      <div>{p.from || "A way of speaking"}</div><div class="faint small">For {p.field || "any work"} · used in {p.uses} {p.uses === 1 ? "reply" : "replies"} · level {p.level}</div>
      <div class="persona-opts">{p.likes > 0 && <Badge tone="ok">{p.likes} liked</Badge>}{p.dislikes > 0 && <Badge>{p.dislikes} not</Badge>}{p.rested && <Badge tone="warn">Resting</Badge>}
        <Segmented label="How strongly it comes through" value={String(p.strength)} options={([1, 2, 3] as const).map((n) => [String(n), STRENGTH[n]] as [string, string])} onChange={(v) => save({ strength: Number(v) as 1 | 2 | 3 }, "edited", `Strength: ${STRENGTH[Number(v) as 1 | 2 | 3].toLowerCase()}`)} /></div>
    </div></div>
    <Colour key={p.hue} p={p} onPick={(hue) => save({ hue }, "edited", "New colour")} />
    <div class="persona-set"><div><b>Writes first</b><span class="faint small">Now and then it messages you on its own, in a chat it speaks in that has gone quiet. {p.reach === 2 ? "Up to 3 times a day" : p.reach ? "At most once a day" : "Off"}{p.reach ? ", between 9:00 and 22:00 on the device." : "."}</span></div>
      <Segmented label="Writes first" value={String(p.reach ?? 0)} options={[["0", "Never"], ["1", "Rarely"], ["2", "More"]] as [string, string][]} onChange={(v) => save({ reach: v === "0" ? undefined : Number(v) as 1 | 2 }, "edited", v === "0" ? "No longer writes first" : v === "1" ? "May write first, rarely" : "May write first, more often")} /></div>
    {edit ? <form onSubmit={(e) => { e.preventDefault(); save({ name: edit.name, voice: edit.voice, quirks: edit.quirks.split("\n"), work: edit.work.split(/[\s,]+/) }); }}>
      {input("name", "Name", 1)}{input("voice", "Voice", 4)}{input("quirks", "Habits, one per line", 3)}{input("work", "Comes up for", 2, "Words about the work. Two in a conversation are enough for it to be picked.")}
      <div class="row-actions"><Button type="submit" primary>Save</Button><Button onClick={() => setEdit(null)}>Cancel</Button></div>
    </form> : <>
      <p>{p.voice}</p>
      {p.quirks.length > 0 && <ul class="persona-list">{p.quirks.map((q) => { const on = !!p.pinned?.includes(q); return <li key={q}><span>{q}</span><IconButton icon="pin" class={on ? "btn-on" : ""} aria-pressed={on} label={on ? "Pinned: it stays. Unpin" : "Pin: keep this habit however it develops"}
        onClick={() => save({ pinned: on ? p.pinned!.filter((x) => x !== q) : [...(p.pinned ?? []), q] }, "edited", on ? "Unpinned a habit" : "Pinned a habit")} /></li>; })}</ul>}
      {p.skill && <div class="persona-skill"><button type="button" aria-expanded={skill} onClick={() => setSkill(!skill)}><Icon name="chevron-right" size={14} class={"chev" + (skill ? " open" : "")} /><b>{p.skill.title}</b><span class="faint small truncate">{p.skill.when}</span></button>{skill && <pre>{p.skill.text}</pre>}</div>}
      <Knows p={p} onSave={(v, text) => save(v, "edited", text)} />
      {p.memories.length > 0 && <><h3>Shared moments</h3><ul class="persona-list">{p.memories.map((m) => <li key={m}><span>{m}</span><IconButton icon="x" label={`Forget "${m}"`} onClick={() => save({ memories: p.memories.filter((x) => x !== m) }, "edited", "A moment was forgotten")} /></li>)}</ul></>}
      <div class="persona-opts">
        <Button sm icon="arrow-up" disabled={busy} onClick={() => onGrow("deepen")}>Develop further</Button>
        <Button sm icon="image" disabled={busy} onClick={() => onGrow("portrait")}>{p.avatar ? "New portrait" : "Draw a portrait"}</Button>
        <Button sm icon="pencil" onClick={() => setEdit({ name: p.name, voice: p.voice, quirks: p.quirks.join("\n"), work: p.work.join(", ") })}>Edit</Button>
        <Button sm onClick={() => p.rested ? save({ rested: undefined }, "woken") : save({ rested: true }, "rested")}>{p.rested ? "Bring back" : "Let it rest"}</Button>
        <Button sm danger icon="trash" onClick={() => { if (confirm(`Delete ${p.name}? This removes it from your devices.`)) onDelete(); }}>Delete</Button>
      </div>
    </>}
    <h3>History</h3>
    <ol class="persona-history">{p.history.map((h, i) => <li key={i}><Icon name={WHAT[h.what][0]} size={13} /><span>{WHAT[h.what][1]}{h.text && <span class="faint">: {h.text}</span>}</span><time class="faint xs">{new Date(h.at).toLocaleDateString([], { day: "numeric", month: "short" })}</time></li>)}</ol>
  </Sheet>;
}
