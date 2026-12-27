import { useEffect, useState } from "preact/hooks";
import { AgentPage, stateOf, useDesks } from "./agents.tsx";
import type { ThreadSummary, Turn } from "../shared/agentchat.ts";
import { PERSONA, cleanPersona, mergePersonas, revised, revOf, type Persona, type PersonaEvent, type PersonaRef, type PersonaSettings, type PersonaState } from "../shared/persona.ts";
import { LESSON, LESSON_LABEL, cleanLesson, rankOf, sureness, type Lesson, type LessonKind } from "../shared/lessons.ts";
import { api, rpc, toast, useLoad } from "./api.ts";
import { type AgentInfo, AgentPicker, useAgentChoice } from "./chat/picker.tsx";
import { useDirectory } from "./calendar/directory.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { Menu } from "./menu.tsx";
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
/** Who is speaking, above a reply. */
export const SpokenBy = ({ dev, p, first }: { dev: string; p: PersonaRef; /** It wrote by itself: when. */ first?: string }) => <div class="persona-by"><RefAvatar dev={dev} p={p} size={18} /><span>{p.name}</span>{first && <span class="faint xs">out of the blue · {first}</span>}</div>;

/** Under a reply: agents that read it on their own and left it at that. */
export const SeenBy = ({ dev, seen }: { dev: string; seen: NonNullable<Turn["seen"]> }) => <div class="seen-by" title={seen.map((p) => `${p.name} read this at ${new Date(p.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} and had nothing to add`).join("\n")}>{seen.map((p) => <RefAvatar key={p.id} dev={dev} p={p} size={16} />)}<span>{seen.length > 1 ? `${seen.length} agents` : seen[0]!.name} read this</span></div>;
/** Under the latest reply while agents read along; "read this" takes its place. */
export function ReadingNow({ dev, who }: { dev: string; who: PersonaRef[] }) {
  const names = who.map((p) => p.name), text = `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)} are` : `${names[0]} is`} reading`;
  return <span class="reading-now" role="status" aria-label={text} title={`${text} along. They may say something, or not.`}><span class="faces">{who.map((p) => <RefAvatar key={p.id} dev={dev} p={p} size={18} />)}</span><span class="truncate">{text}…</span></span>;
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
  };
  return { able, states, nameOf: (id: string) => dir.devices.find((d) => d.id === id)?.name ?? id, everyone: everyone.filter((p) => !p.deleted), settings, ready, busy, tell, reload, loading: dir.loading || (able.length > 0 && !ready), old: dir.devices.filter((d) => d.online && d.protocol < PROTOCOL).map((d) => d.name) };
}

const fmt = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
const STRENGTH = { 1: "A hint", 2: "Clear", 3: "Full" } as const;
const WHAT: Record<PersonaEvent["what"], [IconName, string]> = {
  made: ["plus", "Joined"], liked: ["thumbs-up", "You liked it"], disliked: ["thumbs-down", "You did not like it"], deeper: ["arrow-up", "Grew"], learned: ["arrow-up", "Learned from a chat"], toned: ["minus", "Toned down"],
  edited: ["pencil", "Changed"], portrait: ["image", "New portrait"], rested: ["minus", "Put to rest"], woken: ["refresh", "Back again"], moment: ["message", "Shared moment"],
};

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
  const detail = open && <Detail key={open.id} p={open} busy={!!a.busy || !able || !s?.enabled} onClose={() => go(route.parts)} onSave={(p) => a.tell("persona.put", { persona: p })} onDelete={async () => { await a.tell("persona.delete", { id: open.id }); go(["personalities"]); }}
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
          <span class="faint small">Agents cannot open files or run anything themselves. They can read your chats on your devices, which goes to the model they run on; keep them out of one in its menu.</span>
        </div>}
      </Card>
      {s.enabled && <div class="persona-new"><Button icon="plus" primary disabled={!able} onClick={() => go(["personalities"], { new: "1" })}>New agent</Button></div>}
      {failed && <Notice tone="warn">{failed}{seed && " Your description is still in the form."}</Notice>}
      {s.enabled && able && route.q.get("new") && <Create devices={a.states.filter((x) => x.scout).map((x) => ({ id: x.dev, name: a.nameOf(x.dev) }))} busy={a.states.filter((x) => x.busy).map((x) => x.dev)} seed={seed} setSeed={setSeed} onClose={() => go(["personalities"])}
        onMake={async (dev, engine) => { if (await start("persona.scout", { wish: seed.trim(), ...engine }, dev)) go(["personalities"]); }} />}
      {s.enabled && !able && <Notice>New ones are made by a coding agent, which no online device has.</Notice>}
      {a.busy && <p class="faint small" role="status">Working in the background: {a.busy.toLowerCase()}. This can take a minute.</p>}
      {!list.length ? <Empty icon="smile" title="Nobody here yet">{s.enabled ? "Describe one above, then start its session." : "Turn it on, then describe your first one."}</Empty>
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
type Draft = { id?: string; kind: LessonKind; topic: string; text: string };
const KINDS = ["taste", "fact", "view"] as const;
/** Write a note, or correct one. What the person writes counts as sure. */
function NoteForm({ draft, onDone, onSave, onForget }: { draft: Draft; onDone: () => void; onSave: (d: Draft) => void; onForget?: () => void }) {
  const [d, setD] = useState(draft);
  return <form class="note-form" onSubmit={(e) => { e.preventDefault(); if (d.text.trim()) onSave(d); }}>
    <textarea rows={2} maxLength={LESSON.text} value={d.text} aria-label="Note" placeholder="I like short answers with the result first" ref={(el) => { if (el && !el.dataset.on) { el.dataset.on = "1"; el.focus(); } }} onInput={(e) => setD({ ...d, text: e.currentTarget.value })} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onDone(); } }} />
    <div class="note-row"><Select sm inline label="What kind of note" value={d.kind} options={KINDS.map((k) => ({ value: k, label: LESSON_LABEL[k] }))} onChange={(v) => setD({ ...d, kind: v as LessonKind })} />
      <input value={d.topic} maxLength={LESSON.topic} aria-label="What it is about" placeholder="About (optional)" onInput={(e) => setD({ ...d, topic: e.currentTarget.value })} /></div>
    <div class="note-row"><Button type="submit" sm primary disabled={!d.text.trim()}>Save</Button><Button sm onClick={onDone}>Cancel</Button>{onForget && <Button sm danger icon="trash" onClick={onForget}>Forget</Button>}</div>
  </form>;
}
/** What it remembers. The person has the last word: they add notes, correct them, and one they remove stays gone. */
function Memory({ p, onSave }: { p: Persona; onSave: (v: Partial<Persona>, text: string) => void }) {
  const [kind, setKind] = useState<LessonKind | "all">("all"), [q, setQ] = useState(""), [open, setOpen] = useState(""), list = p.lessons ?? [], rank = rankOf(list), find = q.trim().toLowerCase();
  const shown = list.filter((l) => (kind === "all" || l.kind === kind) && (!find || `${l.topic} ${l.text}`.toLowerCase().includes(find)));
  const keep = (d: Draft) => {
    const was = list.find((l) => l.id === d.id), now = Date.now(), id = was?.id ?? Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, "0")).join("");
    const l = cleanLesson({ id, kind: d.kind, topic: d.topic.trim() || "general", text: d.text, seen: Math.max(4, was?.seen ?? 0), first: was?.first ?? now, at: Math.max(now, (was?.at ?? 0) + 1) });
    if (!l) { toast("Write it in plain words, without links", true); return; }
    if (!was && list.length >= LESSON.max) { toast(`It keeps ${LESSON.max} notes. Forget one first`, true); return; }
    onSave({ lessons: [l, ...list.filter((x) => x !== was)] }, was ? "You corrected a note" : "You told it something"); setOpen("");
  };
  const forget = (l: Lesson) => { onSave({ lessons: list.filter((x) => x !== l), dropped: [l.id, ...(p.dropped ?? [])] }, "A note was removed"); setOpen(""); };
  return <section class="memory">
    <div class="memory-top"><span class="small"><b>{rank.name}</b></span><progress max={1} value={rank.part} aria-label="Way to the next rank" /><Button sm icon="plus" onClick={() => setOpen(open === "new" ? "" : "new")}>Tell it something</Button></div>
    {open === "new" && <NoteForm draft={{ kind: "taste", topic: "", text: "" }} onDone={() => setOpen("")} onSave={keep} />}
    {list.length > 0 && <Segmented label="Kind of note" value={kind} options={[["all", "All"], ["taste", "You"], ["fact", "Subject"], ["view", "Opinions"]] as [LessonKind | "all", string][]} onChange={setKind} />}
    {list.length > 8 && <input type="search" value={q} aria-label="Search its notes" placeholder="Search its notes" onInput={(e) => setQ(e.currentTarget.value)} />}
    {!list.length ? <p class="faint small">Nothing yet. It takes notes as you work together, and you can tell it things yourself.</p> : !shown.length ? <p class="faint small">No notes like that.</p>
      : <ul class="notes">{shown.map((l) => <li key={l.id}>{open === l.id ? <NoteForm draft={l} onDone={() => setOpen("")} onSave={keep} onForget={() => forget(l)} />
        : <><button type="button" class="note" onClick={() => setOpen(l.id)}><span>{l.text}</span><span class="faint xs">{l.topic} · {sureness(l)}</span></button>
          {l.seen < 4 && <IconButton icon="check" label="That is right: be sure of it" onClick={() => onSave({ lessons: list.map((x) => x === l ? { ...l, seen: 4, at: Math.max(Date.now(), l.at + 1) } : x) }, "You confirmed a note")} />}</>}</li>)}</ul>}
    {p.memories.length > 0 && <><h3>Shared moments</h3><ul class="notes">{p.memories.map((m) => <li key={m}><span class="note">{m}</span><IconButton icon="x" label={`Forget "${m}"`} onClick={() => onSave({ memories: p.memories.filter((x) => x !== m) }, "A moment was forgotten")} /></li>)}</ul></>}
  </section>;
}
/** An agent's profile, opened from outside the Agents page. */
export function ProfileSheet({ p, dir, onClose, onDeleted }: { p: Persona; dir: ReturnType<typeof useAgentDirectory>; onClose: () => void; onDeleted: () => void }) {
  const able = dir.states.find((x) => x.scout)?.dev;
  const grow = async (how: "deepen" | "portrait") => {
    if (!able) return;
    try { await rpc(able, "persona.develop", { id: p.id, how }); toast("Working on it in the background"); dir.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  return <Detail key={p.id} p={p} busy={!!dir.busy || !able || !dir.settings?.enabled} onClose={onClose} onSave={(next) => dir.tell("persona.put", { persona: next })}
    onDelete={async () => { await dir.tell("persona.delete", { id: p.id }); onDeleted(); }} onGrow={(how) => void grow(how)} />;
}
function Detail({ p, busy, onClose, onSave, onDelete, onGrow }: { p: Persona; busy: boolean; onClose: () => void; onSave: (p: Persona) => Promise<void>; onDelete: () => void; onGrow: (how: "deepen" | "portrait") => void }) {
  const [edit, setEdit] = useState<{ name: string; voice: string; quirks: string; work: string } | null>(null), [skill, setSkill] = useState(false), [tab, setTab] = useState<"about" | "memory" | "history">("about");
  const save = (v: Partial<Persona>, what: PersonaEvent["what"] = "edited", text?: string) => {
    const next = cleanPersona(revised(p, v, what, text, Math.max(Date.now(), p.updatedAt + 1)));
    if (!next) { toast("It needs a name and a voice", true); return; }
    void onSave(next); setEdit(null);
  };
  const input = (k: "name" | "voice" | "quirks" | "work", label: string, rows: number, hint?: string) => <Field label={label} id={"p-" + k} hint={hint}><textarea id={"p-" + k} rows={rows} value={edit![k]} onInput={(e) => setEdit({ ...edit!, [k]: e.currentTarget.value })} /></Field>;
  return <Sheet title={p.name} onClose={onClose} large scrollable>
    <div class="persona-hero"><Avatar p={p} svg={p.avatar} size={56} /><div class="persona-who">
      <div class="truncate">{p.from || "A way of speaking"}</div><div class="faint small">{p.field || "Any work"} · {p.uses} {p.uses === 1 ? "reply" : "replies"} · level {p.level}</div>
      {(p.likes > 0 || p.dislikes > 0 || p.rested) && <div class="persona-opts">{p.likes > 0 && <Badge tone="ok">{p.likes} liked</Badge>}{p.dislikes > 0 && <Badge>{p.dislikes} not</Badge>}{p.rested && <Badge tone="warn">Resting</Badge>}</div>}
    </div>
      <Menu label="Profile options" title={p.name} items={[
        { icon: "pencil", label: "Edit", onClick: () => { setTab("about"); setEdit({ name: p.name, voice: p.voice, quirks: p.quirks.join("\n"), work: p.work.join(", ") }); } },
        !busy && { icon: "arrow-up", label: "Develop further", hint: "a background run", onClick: () => onGrow("deepen") },
        !busy && { icon: "image", label: p.avatar ? "New portrait" : "Draw a portrait", hint: "a background run", onClick: () => onGrow("portrait") },
        { icon: "power", label: p.rested ? "Bring back" : "Let it rest", onClick: () => p.rested ? save({ rested: undefined }, "woken") : save({ rested: true }, "rested") },
        { icon: "trash", label: "Delete", danger: true, onClick: () => { if (confirm(`Delete ${p.name}? This removes it from your devices, with the files it kept for itself.`)) onDelete(); } },
      ]} /></div>
    <div class="persona-tabs"><Segmented label="Profile" value={tab} options={[["about", "About"], ["memory", "Memory", p.lessons?.length], ["history", "History"]] as ["about" | "memory" | "history", string, number?][]} onChange={setTab} /></div>
    {tab === "memory" ? <Memory p={p} onSave={(v, text) => save(v, "edited", text)} />
      : tab === "history" ? <ol class="persona-history">{p.history.map((h, i) => <li key={i}><Icon name={WHAT[h.what][0]} size={13} /><span>{WHAT[h.what][1]}{h.text && <span class="faint">: {h.text}</span>}</span><time class="faint xs">{new Date(h.at).toLocaleDateString([], { day: "numeric", month: "short" })}</time></li>)}</ol>
      : edit ? <form class="stack" onSubmit={(e) => { e.preventDefault(); save({ name: edit.name, voice: edit.voice, quirks: edit.quirks.split("\n"), work: edit.work.split(/[\s,]+/) }); }}>
        {input("name", "Name", 1)}{input("voice", "Voice", 4)}{input("quirks", "Habits, one per line", 3)}{input("work", "Good at", 2, "Words about the work.")}
        <div class="row-actions"><Button type="submit" primary>Save</Button><Button onClick={() => setEdit(null)}>Cancel</Button></div>
      </form> : <>
        <p class="persona-voice">{p.voice}</p>
        {p.quirks.length > 0 && <><h3>Habits</h3><ul class="notes">{p.quirks.map((q) => { const on = !!p.pinned?.includes(q); return <li key={q}><span class="note">{q}</span><IconButton icon="pin" class={on ? "btn-on" : ""} aria-pressed={on} label={on ? "Pinned: it stays. Unpin" : "Pin: keep this habit however it develops"}
          onClick={() => save({ pinned: on ? p.pinned!.filter((x) => x !== q) : [...(p.pinned ?? []), q] }, "edited", on ? "Unpinned a habit" : "Pinned a habit")} /></li>; })}</ul></>}
        {p.skill && <div class="persona-skill"><button type="button" aria-expanded={skill} onClick={() => setSkill(!skill)}><Icon name="chevron-right" size={14} class={"chev" + (skill ? " open" : "")} /><b>{p.skill.title}</b><span class="faint small truncate">{p.skill.when}</span></button>{skill && <pre>{p.skill.text}</pre>}</div>}
        <div class="persona-set"><b>Voice strength</b><Segmented label="How strongly it comes through" value={String(p.strength)} options={([1, 2, 3] as const).map((n) => [String(n), STRENGTH[n]] as [string, string])} onChange={(v) => save({ strength: Number(v) as 1 | 2 | 3 }, "edited", `Strength: ${STRENGTH[Number(v) as 1 | 2 | 3].toLowerCase()}`)} /></div>
        <Colour key={p.hue} p={p} onPick={(hue) => save({ hue }, "edited", "New colour")} />
      </>}
  </Sheet>;
}
