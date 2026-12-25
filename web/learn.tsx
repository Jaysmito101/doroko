import { useEffect, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { LearnerRecord, MentorNote, MentorProfile, MentorTopic, MentorTrait } from "../shared/agentchat.ts";
import { allChecks, allHunts, allTopics, allTraits, byProject, learnerKey, progressOf, TREND_MIN, type Trend } from "../shared/learner.ts";
import { rpc, toast } from "./api.ts";
import { useDirectory } from "./calendar/directory.tsx";
import { appendDraft } from "./chat/composer.tsx";
import { isOpen, Rating, ratings, stages, useMentorDefault } from "./chat/mentor.tsx";
import { usePageTitle } from "./prefs.ts";
import { Icon, type IconName } from "./icons.tsx";
import { Activity, HintChart, HINTS, ScoreChart, shortDay, Spark } from "./learn-charts.tsx";
import { useLiveEvents } from "./live.ts";
import { go, href, type Route } from "./router.ts";
import { Badge, Button, Card, Disclosure, Empty, Field, Header, Notice, Section, Segmented, Select, Spinner, Stat, Stats, type Tone } from "./ui.tsx";

/** `ws` is the project's name here, so one project on two devices is one project; `wsId` is where the conversation lives. */
type Rec = LearnerRecord & { dev: string; wsId: string };
const PROTOCOL = 32; // the first that answers chat.learner

/** Every Mentor Mode record on every device that is online. */
function useRecords() {
  const dir = useDirectory();
  const [got, setGot] = useState<Record<string, LearnerRecord[] | null>>({}); // null: it did not answer
  const [n, setN] = useState(0);
  const able = dir.devices.filter((d) => d.online && d.protocol >= PROTOCOL).map((d) => d.id), key = able.join(",");
  useEffect(() => {
    let alive = true;
    for (const id of key.split(",").filter(Boolean)) rpc<LearnerRecord[]>(id, "chat.learner").then((l) => { if (alive) setGot((p) => ({ ...p, [id]: l })); }, () => { if (alive) setGot((p) => ({ ...p, [id]: p[id] ?? null })); });
    return () => { alive = false; };
  }, [key, n]);
  const [stale, setStale] = useState(0);
  useLiveEvents((e) => { if (e.t === "changed" && e.ev === "chat" && able.includes(e.dev)) setStale(Date.now()); }, [key]);
  useEffect(() => { if (!stale) return; const t = setTimeout(() => { setStale(0); setN((v) => v + 1); }, 2500); return () => clearTimeout(t); }, [!stale]); // a reply changes many times; ask once
  const records: Rec[] = able.flatMap((dev) => (got[dev] ?? []).filter((r) => Array.isArray(r.learning?.topics))
    .map((r) => ({ ...r, dev, wsId: r.ws, ws: dir.ws(dev).find((w) => w.id === r.ws)?.name ?? "Removed project" })));
  return {
    records, reload: () => setN((v) => v + 1),
    loading: dir.loading || able.some((id) => !(id in got)),
    missing: dir.devices.filter((d) => !d.online || got[d.id] === null).map((d) => d.name), old: dir.devices.filter((d) => d.online && d.protocol < PROTOCOL).map((d) => d.name),
  };
}

type Tab = "overview" | "skills" | "bugs" | "journal" | "you";
const f1 = (n: number) => n.toFixed(1);
/** Up is good, except for hints. */
function TrendMark({ t, less }: { t: Trend; less?: boolean }) {
  if (t.dir === "unknown") return <Badge>Too early</Badge>;
  const good = t.dir === (less ? "down" : "up"), tone: Tone = t.dir === "flat" ? "neutral" : good ? "ok" : "warn";
  return <Badge tone={tone}><Icon name={t.dir === "up" ? "arrow-up" : t.dir === "down" ? "arrow-down" : "minus"} size={12} /> {t.dir === "flat" ? "Steady" : good ? "Better" : "Worse"}</Badge>;
}

/** Learning (#/learn): what the mentors recorded about you, across projects and devices, and whether you are getting better. */
export function LearnPage({ route }: { route: Route }) {
  usePageTitle("Learning");
  const { records, loading, missing, old, reload } = useRecords();
  const q = route.q, tab = (["overview", "skills", "bugs", "journal", "you"] as const).find((t) => t === q.get("tab")) ?? "overview";
  const chat = q.get("chat") ?? "", project = q.get("project") ?? "";
  const from = chat && records.find((r) => r.id === chat || r.learning.topics.some((t) => t.thread === chat));
  const inProject = project ? records.filter((r) => r.ws === project) : records;
  const shown = from ? [from] : inProject, states = shown.map((r) => r.learning);
  const nav = (o: Record<string, string | undefined>) => go(["learn"], { ...Object.fromEntries(q), ...o });
  const projects = [...new Set(records.map((r) => r.ws))].sort((a, b) => a.localeCompare(b));
  /** Continue in the conversation it is about, with the message ready to send. */
  const ask = (rec: Rec | undefined, text: string, thread?: string) => { if (!rec) return; const id = thread || rec.id; appendDraft(id, text); go(["c", rec.dev, rec.wsId, id]); };
  const owner = (has: (r: Rec) => boolean) => shown.find(has);
  const [mentorDefault] = useMentorDefault();

  let body: ComponentChildren;
  if (loading && !records.length) body = <Spinner />;
  else if (!records.length) body = <Empty icon="mentor" title="Nothing recorded yet">
    <p>Start a chat with Mentor Mode on. What you learn, how you solve bugs and how you are doing shows up here.</p>
    <Button primary onClick={() => go(["new"])}>{mentorDefault ? "Start a mentor chat" : "New chat"}</Button></Empty>;
  else if (tab === "skills") body = <Skills states={states} ask={(topic, text) => ask(owner((r) => r.learning.topics.some((t) => learnerKey(t.topic) === learnerKey(topic))), text)} />;
  else if (tab === "bugs") body = <Bugs shown={shown} />;
  else if (tab === "journal") body = <Journal shown={shown} ask={ask} />;
  else if (tab === "you") body = <You shown={shown} ask={ask} onSaved={reload} />;
  else body = <Overview shown={shown} ask={ask} onProject={from || project ? undefined : (p) => nav({ project: p })} />;

  return <>
    <Header title="Learning" onBack={chat ? () => history.back() : undefined} />
    <div class="page wide learn">
      <div class="learn-filters">
        <Select sm label="Project" value={from ? from.ws : project} options={[{ value: "", label: "All projects" }, ...projects.map((p) => ({ value: p, label: p }))]} onChange={(p) => nav({ project: p || undefined, chat: undefined, dev: undefined })} />
        <Select sm label="Conversation" value={from ? from.id : ""} options={[{ value: "", label: "All conversations" }, ...(from ? records.filter((r) => r.ws === from.ws) : inProject).map((r) => ({ value: r.id, label: r.title }))]} onChange={(c) => nav({ chat: c || undefined, project: c ? undefined : from ? from.ws : project || undefined })} />
        {from && <a class="btn btn-sm" href={href(["c", from.dev, from.wsId, chat])}><Icon name="message" size={14} /> Open chat</a>}
      </div>
      <Segmented label="Learning" value={tab} options={[["overview", "Overview"], ["skills", "Skills"], ["bugs", "Bugs"], ["journal", "Journal"], ["you", "You"]] as [Tab, string][]} onChange={(t) => nav({ tab: t === "overview" ? undefined : t })} />
      {old.length > 0 && <Notice tone="warn">Update Doroko on {old.join(", ")} to include what was learned there.</Notice>}
      {body}
      {missing.length > 0 && records.length > 0 && <p class="faint small">Not included, because offline or not answering: {missing.join(", ")}.</p>}
    </div>
  </>;
}

type Ask = (rec: Rec | undefined, text: string, thread?: string) => void;

function Overview({ shown, ask, onProject }: { shown: Rec[]; ask: Ask; onProject?: (p: string) => void }) {
  const states = shown.map((r) => r.learning), p = progressOf(states), s = p.skill, topics = allTopics(states);
  const half = Math.min(10, Math.floor(s.n / 2));
  const [icon, tone, title]: [IconName, string, string] = s.dir === "up" ? ["arrow-up", "ok", "You’re getting better"] : s.dir === "down" ? ["arrow-down", "warn", "You’re slipping a little"]
    : s.dir === "flat" ? ["minus", "", "You’re holding steady"] : ["history", "", "Too early to tell"];
  const open = shown.flatMap((r) => r.learning.topics.filter(isOpen).map((t) => ({ r, t }))).filter((x, i, l) => l.findIndex((y) => learnerKey(y.t.topic) === learnerKey(x.t.topic)) === i).sort((a, b) => b.t.at - a.t.at);
  const projects = byProject(shown), times = [...allChecks(states).map((c) => c.at), ...allHunts(states).map((h) => h.at), ...states.flatMap((x) => (x.notes ?? []).map((n) => n.at))];
  return <>
    <Card class={"learn-verdict " + tone}>
      <span class="learn-verdict-icon"><Icon name={icon} size={22} /></span>
      <div><h2>{title}</h2>
        <p>{s.dir === "unknown" ? `Your mentor has ${s.n} graded ${s.n === 1 ? "result" : "results"} so far. A direction shows from ${TREND_MIN}.`
          : `Your last ${half} results average ${f1(s.now)} of 5. The ${half} before averaged ${f1(s.before)}.`}</p></div>
    </Card>
    <Stats>
      <Stat label="Skills demonstrated">{topics.filter((t) => t.demonstrated).length}</Stat>
      <Stat label="Bugs you found yourself">{p.solved ? `${p.found} of ${p.solved}` : "None yet"}</Stat>
      <Stat label="Hints per bug">{p.solved ? <>{f1(p.hints.now)} {p.hints.dir !== "unknown" && <TrendMark t={p.hints} less />}</> : "None yet"}</Stat>
      <Stat label="Open questions">{open.length}</Stat>
    </Stats>
    {p.results.length > 0 && <Section title="Your results over time"><Card><ScoreChart results={p.results} /></Card></Section>}
    <div class="learn-two">
      {projects.length > 0 && <Section title={onProject ? "By project" : "This project"}><Card class="learn-rows">
        {projects.map((x) => { const row = <>
          <span class="learn-row-main"><b class="truncate">{x.ws}</b><span class="faint small">{x.progress.skill.n} {x.progress.skill.n === 1 ? "result" : "results"}{x.progress.solved > 0 && ` · found ${x.progress.found} of ${x.progress.solved} bugs`}</span></span>
          <Spark points={x.progress.results} /><span class="learn-num">{x.progress.skill.n ? f1(x.progress.skill.now) : "–"}</span><TrendMark t={x.progress.skill} /></>;
          return onProject ? <button type="button" key={x.ws} class="learn-row" onClick={() => onProject(x.ws)}>{row}</button> : <div key={x.ws} class="learn-row">{row}</div>; })}
      </Card></Section>}
      <Section title="Activity"><Card><Activity times={times} /></Card></Section>
    </div>
    <Section title="Waiting for your answer">{open.length ? <div class="learn-grid">{open.slice(0, 12).map(({ r, t }) => <Card key={r.id + t.topic} class="mentor-topic">
      <div class="mentor-line"><b>{t.topic}</b><Badge tone={t.hold ? "danger" : "warn"}>{t.hold ? "Stop and check" : stages[t.phase]}</Badge></div>
      <p>{t.question}</p>
      <div class="mentor-line faint small"><span>{r.ws} · {shortDay(t.at)}</span>
        <span class="learn-acts"><Button sm ghost onClick={() => ask(r, `Skip the question on “${t.topic}” for now.`, t.thread)}>Skip</Button><Button sm onClick={() => ask(r, `About “${t.topic}”: `, t.thread)}>Answer</Button></span></div>
    </Card>)}</div> : <p class="faint small">Nothing is waiting for you.</p>}</Section>
  </>;
}

function Skills({ states, ask }: { states: Rec["learning"][]; ask: (topic: string, text: string) => void }) {
  const topics = allTopics(states).filter((t) => t.demonstrated || t.last), checks = allChecks(states);
  if (!topics.length) return <Empty icon="check" title="No skills checked yet">Explain an idea in your own words, then apply it yourself. Your rating shows up here.</Empty>;
  const levels = [5, 4, 3, 2, 1].map((n) => ({ n, count: topics.filter((t) => t.last?.rating === n).length })), most = Math.max(1, ...levels.map((l) => l.count));
  const works = [...new Set(topics.map((t) => t.work))];
  return <>
    <Section title="Where your skills stand"><Card class="learn-levels">{levels.map((l) => <div key={l.n} class="learn-level">
      <span class="learn-level-n">{l.n}</span><span>{ratings[l.n]}</span><span class="learn-track"><i style={{ width: (l.count / most) * 100 + "%" }} /></span><span class="learn-num">{l.count}</span></div>)}</Card></Section>
    {works.map((work) => <Section key={work} title={work || "General"}><div class="learn-grid">{topics.filter((t) => t.work === work).sort((a, b) => (b.last?.rating ?? 0) - (a.last?.rating ?? 0)).map((t) => <Skill key={t.topic} t={t} checks={checks.filter((c) => learnerKey(c.topic) === learnerKey(t.topic))} ask={(text) => ask(t.topic, text)} />)}</div></Section>)}
  </>;
}
function Skill({ t, checks, ask }: { t: MentorTopic; checks: ReturnType<typeof allChecks>; ask: (text: string) => void }) {
  return <Card class="mentor-topic">
    <div class="mentor-line"><b>{t.topic}</b>{checks.length > 1 && <Spark points={[...checks].reverse().map((c) => ({ at: c.at, value: c.rating }))} />}</div>
    <Rating value={t.last?.rating} />
    <p>{t.demonstrated?.feedback ?? t.last?.feedback}</p>
    {t.demonstrated && t.phase !== "complete" && <p class="mentor-gap">A later check is open: {t.feedback}</p>}
    {checks.length > 0 && <Disclosure flat title={checks.length === 1 ? "1 check" : `${checks.length} checks`}><div class="mentor-record">{checks.map((c) => <div key={c.at} class="mentor-insight">
      <div class="mentor-line"><Rating value={c.rating} /><span class="faint small">{shortDay(c.at)}{c.result === "recall" && " · Refresher"}</span></div>
      {c.evidence && <blockquote>{c.evidence}</blockquote>}<p>{c.feedback}</p></div>)}</div></Disclosure>}
    <div class="mentor-line faint small"><span>{t.demonstrated ? `Demonstrated · ${shortDay(t.demonstrated.at)}` : `Still learning · ${shortDay(t.at)}`}</span>
      {t.phase === "complete" && <Button sm ghost icon="refresh" onClick={() => ask(`Test me on “${t.topic}” with a situation I haven’t seen yet.`)}>Retest me</Button>}</div>
  </Card>;
}

const OUTCOME: Record<string, [string, Tone]> = { open: ["Still looking", "warn"], found: ["You found it", "ok"], told: ["Your mentor told you", "neutral"], dropped: ["Left alone", "neutral"] };
function Bugs({ shown }: { shown: Rec[] }) {
  const states = shown.map((r) => r.learning), hunts = allHunts(states), p = progressOf(states);
  const done = hunts.filter((h) => h.outcome === "found" || h.outcome === "told").sort((a, b) => a.at - b.at);
  if (!hunts.length) return <Empty icon="search" title="No bugs tracked yet">Bring a bug to your mentor. They help you find it yourself, and how much help you needed shows up here.</Empty>;
  return <>
    <Stats>
      <Stat label="Found yourself">{done.length ? `${p.found} of ${p.solved}` : "None yet"}</Stat>
      <Stat label="Hints per bug">{done.length ? <>{f1(p.hints.now)} {p.hints.dir !== "unknown" && <TrendMark t={p.hints} less />}</> : "None yet"}</Stat>
      <Stat label="How you investigate">{p.bugs.n ? <>{f1(p.bugs.now)} / 5 {p.bugs.dir !== "unknown" && <TrendMark t={p.bugs} />}</> : "Not rated"}</Stat>
      <Stat label="Still looking">{hunts.filter((h) => h.outcome === "open").length}</Stat>
    </Stats>
    {done.length > 0 && <Section title="Help each bug took (lower is better)"><Card><HintChart hunts={done} /></Card></Section>}
    <Section title="Bugs"><div class="learn-grid">{hunts.map((h) => { const r = shown.find((x) => x.learning.hunts?.some((y) => y.first === h.first && learnerKey(y.topic) === learnerKey(h.topic))), [label, tone] = OUTCOME[h.outcome]!;
      return <Card key={h.first + h.topic} class="mentor-topic">
        <div class="mentor-line"><b>{h.topic}</b><Badge tone={tone}>{label}</Badge></div>
        {/* while it is open, the mentor's note could give the cause away */}
        {h.outcome === "open" ? <p class="faint">Your mentor’s notes appear once this is solved.</p> : <>{h.rating && <span class="small">Investigated: <b>{h.rating} of 5</b></span>}<p>{h.feedback}</p></>}
        <div class="mentor-line faint small"><span>{r?.ws ?? h.work} · {shortDay(h.at)} · {h.steps} {h.steps === 1 ? "reply" : "replies"}{h.outcome !== "open" && ` · ${HINTS[h.hints]}`}</span>
          {r && <a class="btn btn-sm btn-ghost" href={href(["c", r.dev, r.wsId, h.thread || r.id])}>Open chat</a>}</div>
      </Card>; })}</div></Section>
  </>;
}

const KIND: Record<MentorNote["kind"], string> = { work: "Work", behaviour: "Habit", question: "Question" };
function Journal({ shown, ask }: { shown: Rec[]; ask: Ask }) {
  const [kind, setKind] = useState<"all" | MentorNote["kind"]>("all"), [limit, setLimit] = useState(60);
  const seen = new Set<string>();
  const all = shown.flatMap((r) => (r.learning.notes ?? []).map((n) => ({ r, n }))).filter(({ n }) => { const k = `${n.at}\0${n.topic}\0${n.text}`; return !seen.has(k) && !!seen.add(k); }).sort((a, b) => b.n.at - a.n.at);
  if (!all.length) return <Empty icon="list" title="Nothing noted yet">Your work, your habits and questions you moved past are kept here.</Empty>;
  const list = all.filter(({ n }) => kind === "all" || n.kind === kind), page = list.slice(0, limit), days = [...new Set(page.map(({ n }) => shortDay(n.at)))];
  return <>
    <Segmented label="Kind" value={kind} options={[["all", "All"], ["work", "Work"], ["behaviour", "Habits"], ["question", "Questions"]] as ["all" | MentorNote["kind"], string][]} onChange={(k) => { setKind(k); setLimit(60); }} />
    {!page.length && <p class="faint small">Nothing of this kind yet.</p>}
    {days.map((d) => <Section key={d} title={d}><Card class="learn-log">{page.filter(({ n }) => shortDay(n.at) === d).map(({ r, n }, i) => <div key={i} class="learn-entry">
      <Badge>{KIND[n.kind]}</Badge>
      <div><b>{n.work || n.topic}</b><p>{n.text}</p><div class="mentor-line faint small"><span>{r.ws}{n.work && ` · ${n.topic}`}{n.reason && ` · ${n.reason}`}</span>
        {n.kind === "question" && <Button sm ghost icon="undo" onClick={() => ask(r, `Ask me again about “${n.topic}”: ${n.text}`)}>Pick up again</Button>}</div></div>
    </div>)}</Card></Section>)}
    {list.length > limit && <Button onClick={() => setLimit(limit + 60)}>Show more</Button>}
  </>;
}

const ASPECT: Record<MentorTrait["aspect"], string> = { personality: "Personality", work: "How you work", understanding: "How you understand things", pattern: "Patterns" };
function You({ shown, ask, onSaved }: { shown: Rec[]; ask: Ask; onSaved: () => void }) {
  const states = shown.map((r) => r.learning), traits = allTraits(states), most = Math.max(1, ...traits.map((t) => t.seen));
  const insights = [...new Map(allChecks(states).filter((c) => c.insight).map((c) => [c.insight!, c])).values()].slice(0, 12);
  return <>
    {traits.length ? <div class="learn-two">{(Object.keys(ASPECT) as MentorTrait["aspect"][]).map((a) => { const list = traits.filter((t) => t.aspect === a);
      return list.length > 0 && <Section key={a} title={ASPECT[a]}><Card class="learn-log">{list.map((t) => <div key={t.name} class="learn-trait">
        <div class="mentor-line"><b>{t.name}</b><span class="faint small">Seen {t.seen}×</span></div>
        <span class="learn-track"><i style={{ width: (t.seen / most) * 100 + "%" }} /></span>
        <p>{t.text}</p>{t.evidence && <blockquote>{t.evidence}</blockquote>}
        <div class="mentor-line faint small"><span>{shortDay(t.at)}</span><Button sm ghost onClick={() => ask(shown.find((r) => r.learning.traits?.some((x) => learnerKey(x.name) === learnerKey(t.name))), `Forget what you noted about “${t.name}”. It’s not right because `)}>Not true</Button></div>
      </div>)}</Card></Section>; })}</div> : <Empty icon="user" title="Nothing noticed yet">Patterns in how you work and answer appear here.</Empty>}
    {insights.length > 0 && <Section title="From your answers"><Card class="learn-log">{insights.map((c) => <div key={c.at + c.topic} class="learn-trait"><p>{c.insight}</p><span class="faint small">{c.topic} · {shortDay(c.at)}</span></div>)}</Card></Section>}
    <Section title="Your goals">{shown.length === 1 ? <Goals key={shown[0]!.id} rec={shown[0]!} onSaved={onSaved} /> : <Card class="learn-log">
      {shown.map((r) => <div key={r.dev + r.id} class="learn-trait"><div class="mentor-line"><b>{r.title}</b><Button sm ghost onClick={() => go(["learn"], { tab: "you", chat: r.id })}>Edit</Button></div><p class={r.learning.profile.goal ? "" : "faint"}>{r.learning.profile.goal || "No goal set"}</p></div>)}</Card>}</Section>
    <p class="faint small">Ratings and observations are your mentor’s judgement of your own replies. Mentors in your other conversations on the same device can read them too.</p>
  </>;
}
function Goals({ rec, onSaved }: { rec: Rec; onSaved: () => void }) {
  const [edits, setEdits] = useState<Partial<MentorProfile>>({}), [saving, setSaving] = useState(false), saved = rec.learning.profile;
  const save = async () => {
    setSaving(true);
    try { await rpc(rec.dev, "chat.mentorProfile", { thread: rec.id, ...saved, ...edits }); setEdits({}); onSaved(); toast("Profile saved"); }
    catch (e) { toast((e as Error).message, true); }
    setSaving(false);
  };
  const field = (k: keyof MentorProfile, label: string, placeholder: string) => <Field label={label} id={"learn-" + k}>
    <textarea id={"learn-" + k} rows={3} maxLength={500} placeholder={placeholder} value={edits[k] ?? saved[k]} onInput={(e) => { const value = e.currentTarget.value; setEdits((d) => ({ ...d, [k]: value })); }} /></Field>;
  return <Card class="mentor-record">
    {field("goal", "What I want to learn", "For example: understand how the sync protocol handles conflicts")}
    {field("preferences", "How I learn best", "For example: start from a real bug, keep hints small")}
    {field("reflection", "My reflection", "What feels solid? What still feels shaky?")}
    <div><Button primary disabled={saving || !Object.keys(edits).length} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button></div>
  </Card>;
}
