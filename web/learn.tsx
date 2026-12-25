import { useEffect, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { JournalEntry, JournalPage, LearnerRecord, MentorNote, MentorProfile, MentorTopic, MentorTrait } from "../shared/agentchat.ts";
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
import { Badge, Button, Card, Empty, Field, Header, IconButton, Notice, Section, Segmented, Select, Spinner, Stat, Stats, type Tone } from "./ui.tsx";

/** `ws` is the project's name here, so one project on two devices is one project; `wsId` is where the conversation lives. */
type Rec = LearnerRecord & { dev: string; wsId: string };
const PROTOCOL = 33; // the first that answers chat.journal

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

const PAGE = 40;
/** "26–50 of 312" with a button each way. Nothing while everything fits on one page. */
function Pager({ at, size, total, onChange }: { at: number; size: number; total: number; onChange: (page: number) => void }) {
  if (total <= size) return null;
  const last = Math.ceil(total / size) - 1;
  return <nav class="learn-pager" aria-label="Pages">
    <span class="faint small" role="status">{at * size + 1}–{Math.min(total, (at + 1) * size)} of {total}</span>
    <IconButton icon="chevron-left" label="Newer" disabled={at <= 0} onClick={() => onChange(at - 1)} />
    <IconButton icon="chevron-right" label="Older" disabled={at >= last} onClick={() => onChange(at + 1)} />
  </nav>;
}
/** A list a page at a time. Changing `on` (what is filtered) goes back to the first page. */
function Paged<T>({ items, size = PAGE, on = "", class: cls, head, children }: { items: T[]; size?: number; on?: string; class?: string; head?: ComponentChildren; children: (x: T) => ComponentChildren }) {
  const [at, setAt] = useState(0);
  useEffect(() => setAt(0), [on]);
  const page = Math.min(at, Math.max(0, Math.ceil(items.length / size) - 1));
  return <><div class={"card learn-table " + (cls ?? "")}>{head && <div class="lr-head" aria-hidden="true">{head}</div>}{items.slice(page * size, (page + 1) * size).map(children)}</div>
    <Pager at={page} size={size} total={items.length} onChange={setAt} /></>;
}
/** One line; everything else about it opens underneath. */
function Row({ line, children }: { line: ComponentChildren; children: ComponentChildren }) {
  return <details class="lr"><summary>{line}</summary><div class="lr-body">{children}</div></details>;
}
const Foot = ({ note, children }: { note: ComponentChildren; children?: ComponentChildren }) => <div class="mentor-line faint small"><span>{note}</span><span class="learn-acts">{children}</span></div>;

const SEARCH: Partial<Record<Tab, string>> = { skills: "Find a skill", bugs: "Find a bug", journal: "Find in the journal", you: "Find a trait" };
/** Learning (#/learn): what the mentors recorded about you, across projects and devices, and whether you are getting better. */
export function LearnPage({ route }: { route: Route }) {
  usePageTitle("Learning");
  const { records, loading, missing, old, reload } = useRecords();
  const q = route.q, tab = (["overview", "skills", "bugs", "journal", "you"] as const).find((t) => t === q.get("tab")) ?? "overview";
  const chat = q.get("chat") ?? "", project = q.get("project") ?? "";
  const [find, setFind] = useState("");
  useEffect(() => setFind(""), [tab]);
  const from = chat && records.find((r) => r.id === chat || r.learning.topics.some((t) => t.thread === chat));
  const inProject = project ? records.filter((r) => r.ws === project) : records;
  const shown = from ? [from] : inProject;
  const nav = (o: Record<string, string | undefined>) => go(["learn"], { ...Object.fromEntries(q), ...o });
  const projects = [...new Set(records.map((r) => r.ws))].sort((a, b) => a.localeCompare(b));
  /** Continue in the conversation it is about, with the message ready to send. */
  const ask: Ask = (rec, text, thread) => { if (!rec) return; const id = thread || rec.id; appendDraft(id, text); go(["c", rec.dev, rec.wsId, id]); };
  const [mentorDefault] = useMentorDefault();
  const list = { shown, ask, find: learnerKey(find), on: [project, chat, learnerKey(find)].join("\0") };

  let body: ComponentChildren;
  if (loading && !records.length) body = <Spinner />;
  else if (!records.length) body = <Empty icon="mentor" title="Nothing recorded yet">
    <p>Start a chat with Mentor Mode on. What you learn, how you solve bugs and how you are doing shows up here.</p>
    <Button primary onClick={() => go(["new"])}>{mentorDefault ? "Start a mentor chat" : "New chat"}</Button></Empty>;
  else if (tab === "skills") body = <Skills {...list} />;
  else if (tab === "bugs") body = <Bugs {...list} />;
  else if (tab === "journal") body = <Journal {...list} thread={from ? from.id : undefined} project={project} />;
  else if (tab === "you") body = <You {...list} onSaved={reload} />;
  else body = <Overview {...list} onProject={from || project ? undefined : (p) => nav({ project: p })} />;

  return <>
    <Header title="Learning" onBack={chat ? () => history.back() : undefined} />
    <div class="page learn">
      <div class="learn-bar">
        <Segmented label="Learning" value={tab} options={[["overview", "Overview"], ["skills", "Skills"], ["bugs", "Bugs"], ["journal", "Journal"], ["you", "You"]] as [Tab, string][]} onChange={(t) => nav({ tab: t === "overview" ? undefined : t })} />
        <div class="learn-filters">
          {SEARCH[tab] && records.length > 0 && <input type="search" class="learn-find" maxLength={100} placeholder={SEARCH[tab]} aria-label={SEARCH[tab]} value={find} onInput={(e) => setFind(e.currentTarget.value)} />}
          <Select sm label="Project" value={from ? from.ws : project} options={[{ value: "", label: "All projects" }, ...projects.map((p) => ({ value: p, label: p }))]} onChange={(p) => nav({ project: p || undefined, chat: undefined })} />
          <Select sm search label="Conversation" value={from ? from.id : ""} options={[{ value: "", label: "All conversations" }, ...(from ? records.filter((r) => r.ws === from.ws) : inProject).map((r) => ({ value: r.id, label: r.title }))]} onChange={(c) => nav({ chat: c || undefined, project: c ? undefined : from ? from.ws : project || undefined })} />
          {from && <a class="btn btn-sm" href={href(["c", from.dev, from.wsId, chat])}><Icon name="message" size={14} /> Open chat</a>}
        </div>
      </div>
      {old.length > 0 && <Notice tone="warn">Update Doroko on {old.join(", ")} to include what was learned there.</Notice>}
      {body}
      {missing.length > 0 && records.length > 0 && <p class="faint small">Not included, because offline or not answering: {missing.join(", ")}.</p>}
    </div>
  </>;
}

type Ask = (rec: Rec | undefined, text: string, thread?: string) => void;
/** `find`: what to look for, "" for everything. `on` changes with any filter. */
type ListProps = { shown: Rec[]; ask: Ask; find: string; on: string };
const has = (find: string, ...text: (string | undefined)[]) => !find || learnerKey(text.join(" ")).includes(find);

function Overview({ shown, ask, on, onProject }: ListProps & { onProject?: (p: string) => void }) {
  const states = shown.map((r) => r.learning), p = progressOf(states), s = p.skill, topics = allTopics(states);
  const half = Math.min(10, Math.floor(s.n / 2));
  const [icon, tone, title]: [IconName, string, string] = s.dir === "up" ? ["arrow-up", "ok", "You’re getting better"] : s.dir === "down" ? ["arrow-down", "warn", "You’re slipping a little"]
    : s.dir === "flat" ? ["minus", "", "You’re holding steady"] : ["history", "", "Too early to tell"];
  const seen = new Set<string>();
  const open = shown.flatMap((r) => r.learning.topics.filter(isOpen).map((t) => ({ r, t }))).sort((a, b) => b.t.at - a.t.at).filter(({ t }) => { const k = learnerKey(t.topic); return !seen.has(k) && !!seen.add(k); });
  const times = [...allChecks(states).map((c) => c.at), ...allHunts(states).map((h) => h.at), ...shown.flatMap((r) => r.noted)];
  return <>
    <Card class={"learn-verdict " + tone}>
      <span class="learn-verdict-icon"><Icon name={icon} size={18} /></span>
      <div class="learn-verdict-text"><h2>{title}</h2>
        <p class="small">{s.dir === "unknown" ? `${s.n} graded ${s.n === 1 ? "result" : "results"} so far. A direction shows from ${TREND_MIN}.`
          : `Last ${half} results: ${f1(s.now)} of 5. The ${half} before: ${f1(s.before)}.`}</p></div>
      <Stat label="Demonstrated">{topics.filter((t) => t.demonstrated).length}</Stat>
      <Stat label="Bugs found">{p.solved ? `${p.found} of ${p.solved}` : "–"}</Stat>
      <Stat label="Hints per bug">{p.solved ? <>{f1(p.hints.now)} {p.hints.dir !== "unknown" && <TrendMark t={p.hints} less />}</> : "–"}</Stat>
      <Stat label="Open questions">{open.length}</Stat>
    </Card>
    <div class="learn-two">
      <div class="learn-col">
      {p.results.length > 0 && <Section title="Results over time"><Card><ScoreChart results={p.results} /></Card></Section>}
      <Section title="Waiting for your answer">{open.length ? <Paged items={open} size={8} on={on} class="lt-open">{({ r, t }) => <Row key={r.dev + r.id + t.topic} line={<>
          <b class="truncate">{t.topic}</b><span class="truncate lr-text">{t.question}</span><Badge tone={t.hold ? "danger" : "warn"}>{t.hold ? "Stop and check" : stages[t.phase]}</Badge></>}>
          <p>{t.question}</p>
          <Foot note={`${r.ws} · ${shortDay(t.at)}`}><Button sm ghost onClick={() => ask(r, `Skip the question on “${t.topic}” for now.`, t.thread)}>Skip</Button><Button sm onClick={() => ask(r, `About “${t.topic}”: `, t.thread)}>Answer</Button></Foot>
        </Row>}</Paged> : <p class="faint small">Nothing is waiting for you.</p>}</Section>
      </div>
      <div class="learn-col">
      <Section title={onProject ? "By project" : "This project"}><Paged items={byProject(shown)} size={6} on={on} class="learn-rows">{(x) => { const row = <>
        <b class="truncate">{x.ws}</b><span class="faint small learn-row-note">{x.progress.skill.n} {x.progress.skill.n === 1 ? "result" : "results"}{x.progress.solved > 0 && ` · ${x.progress.found} of ${x.progress.solved} bugs`}</span>
        <Spark points={x.progress.results} /><span class="learn-num">{x.progress.skill.n ? f1(x.progress.skill.now) : "–"}</span><TrendMark t={x.progress.skill} /></>;
        return onProject ? <button type="button" key={x.ws} class="learn-row" onClick={() => onProject(x.ws)}>{row}</button> : <div key={x.ws} class="learn-row">{row}</div>; }}</Paged></Section>
      <Section title="Activity"><Card><Activity times={times} /></Card></Section>
      </div>
    </div>
  </>;
}

const None = () => <p class="faint small">Nothing matches.</p>;

function Skills({ shown, ask, find, on }: ListProps) {
  const states = shown.map((r) => r.learning), all = allTopics(states).filter((t) => t.demonstrated || t.last), checks = new Map<string, ReturnType<typeof allChecks>>();
  const [level, setLevel] = useState(0);
  if (!all.length) return <Empty icon="check" title="No skills checked yet">Explain an idea in your own words, then apply it yourself. Your rating shows up here.</Empty>;
  for (const c of allChecks(states)) { const k = learnerKey(c.topic); checks.set(k, [...(checks.get(k) ?? []), c]); }
  const levels = [5, 4, 3, 2, 1].map((n) => ({ n, count: all.filter((t) => t.last?.rating === n).length }));
  const list = all.filter((t) => (!level || t.last?.rating === level) && has(find, t.topic, t.work, t.feedback));
  return <>
    <div class="learn-levels" role="group" aria-label="Show one level">{levels.map((l) => <button type="button" key={l.n} class="learn-level" aria-pressed={level === l.n} onClick={() => setLevel(level === l.n ? 0 : l.n)}>
      <span class="truncate">{l.n} · {ratings[l.n]}</span><b class="learn-num">{l.count}</b><span class="learn-track"><i style={{ width: (l.count / all.length) * 100 + "%" }} /></span></button>)}</div>
    {list.length ? <Paged items={list} on={on + level} class="lt-skills" head={<><span>Skill</span><span>Latest feedback</span><span>Level</span><span>Trend</span><span>Last</span></>}>{(t) => { const own = checks.get(learnerKey(t.topic)) ?? [];
      const rec = () => shown.find((r) => r.learning.topics.some((x) => learnerKey(x.topic) === learnerKey(t.topic)));
      return <Row key={t.topic} line={<><b class="truncate">{t.topic}</b><span class="truncate lr-text">{t.last?.feedback ?? t.demonstrated?.feedback}</span><Rating value={t.last?.rating} />
        <Spark points={own.map((c) => ({ at: c.at, value: c.rating })).reverse()} /><time class="lr-date">{shortDay(t.at)}</time></>}>
        {t.demonstrated && t.phase !== "complete" && <p class="mentor-gap">A later check is open: {t.feedback}</p>}
        {own.slice(0, 5).map((c) => <div key={c.at} class="mentor-insight"><div class="mentor-line"><Rating value={c.rating} /><span class="faint small">{shortDay(c.at)}{c.result === "recall" && " · Refresher"}</span></div>
          {c.evidence && <blockquote>{c.evidence}</blockquote>}<p>{c.feedback}</p></div>)}
        <Foot note={<>{t.work && `${t.work} · `}{t.demonstrated ? `Demonstrated ${shortDay(t.demonstrated.at)}` : "Still learning"}{own.length > 5 && ` · latest 5 of ${own.length} checks`}</>}>
          {t.phase === "complete" && <Button sm ghost icon="refresh" onClick={() => ask(rec(), `Test me on “${t.topic}” with a situation I haven’t seen yet.`)}>Retest me</Button>}</Foot>
      </Row>; }}</Paged> : <None />}
  </>;
}

const OUTCOME: Record<string, [string, Tone]> = { open: ["Still looking", "warn"], found: ["You found it", "ok"], told: ["Told", "neutral"], dropped: ["Left alone", "neutral"] };
function Bugs({ shown, find, on }: ListProps) {
  const states = shown.map((r) => r.learning), hunts = allHunts(states), p = progressOf(states);
  const done = hunts.filter((h) => h.outcome === "found" || h.outcome === "told").sort((a, b) => a.at - b.at);
  if (!hunts.length) return <Empty icon="search" title="No bugs tracked yet">Bring a bug to your mentor. They help you find it yourself, and how much help you needed shows up here.</Empty>;
  const list = hunts.filter((h) => has(find, h.topic, h.work, h.outcome === "open" ? "" : h.feedback));
  return <>
    <Card class="learn-verdict">
      <Stat label="Found yourself">{done.length ? `${p.found} of ${p.solved}` : "–"}</Stat>
      <Stat label="Hints per bug">{done.length ? <>{f1(p.hints.now)} {p.hints.dir !== "unknown" && <TrendMark t={p.hints} less />}</> : "–"}</Stat>
      <Stat label="How you investigate">{p.bugs.n ? <>{f1(p.bugs.now)} / 5 {p.bugs.dir !== "unknown" && <TrendMark t={p.bugs} />}</> : "–"}</Stat>
      <Stat label="Still looking">{hunts.filter((h) => h.outcome === "open").length}</Stat>
    </Card>
    {done.length > 0 && <Section title="Help each bug took (lower is better)"><Card><HintChart hunts={done} /></Card></Section>}
    {list.length ? <Paged items={list} on={on} class="lt-bugs" head={<><span>Bug</span><span>How it went</span><span>Outcome</span><span>Help</span><span>Score</span><span>Last</span></>}>{(h) => { const r = shown.find((x) => x.learning.hunts?.some((y) => y.first === h.first && learnerKey(y.topic) === learnerKey(h.topic))), [label, tone] = OUTCOME[h.outcome]!, open = h.outcome === "open";
      // while it is open, the mentor's note could give the cause away
      const note = open ? "Your mentor’s notes appear once this is solved." : h.feedback;
      return <Row key={h.first + h.topic} line={<><b class="truncate">{h.topic}</b><span class="truncate lr-text">{note}</span><Badge tone={tone}>{label}</Badge>
        <span class="lr-dim">{open ? "" : HINTS[h.hints]}</span><span class="lr-dim">{h.rating ? `${h.rating} / 5` : ""}</span><time class="lr-date">{shortDay(h.at)}</time></>}>
        <p>{note}</p>
        <Foot note={`${r?.ws ?? h.work} · ${h.steps} ${h.steps === 1 ? "reply" : "replies"}${open ? "" : ` · ${HINTS[h.hints]}`}`}>{r && <a class="btn btn-sm btn-ghost" href={href(["c", r.dev, r.wsId, h.thread || r.id])}>Open chat</a>}</Foot>
      </Row>; }}</Paged> : <None />}
  </>;
}

type Kind = "all" | MentorNote["kind"];
const KIND: Record<MentorNote["kind"], string> = { work: "Work", behaviour: "Habit", question: "Question" };
/**
 * Read from the devices a page at a time, however long it gets. Each device pages its own notes, so a page here remembers how far into
 * every device's list it starts.
 */
function Journal({ shown, ask, find, on, thread, project }: ListProps & { thread?: string; project: string }) {
  const [kind, setKind] = useState<Kind>("all"), [starts, setStarts] = useState<Record<string, number>[]>([{}]), [error, setError] = useState("");
  const [page, setPage] = useState<{ key: string; rows: (JournalEntry & { dev: string })[]; total: number; next: Record<string, number> } | null>(null);
  const devs = [...new Set(shown.map((r) => r.dev))], filter = on + "\0" + kind, start = starts[starts.length - 1]!, noted = shown.reduce((n, r) => n + r.noted.length, 0);
  useEffect(() => setStarts([{}]), [filter]);
  const key = JSON.stringify([filter, start, devs, noted]);
  useEffect(() => {
    let alive = true;
    const run = async () => {
      const got = await Promise.all(devs.map(async (dev) => {
        const ws = [...new Set(shown.filter((r) => r.dev === dev).map((r) => r.wsId))].slice(0, 100);
        return { dev, ...await rpc<JournalPage>(dev, "chat.journal", { from: start[dev] ?? 0, limit: PAGE, ...(thread ? { thread } : project ? { ws } : {}), ...(kind === "all" ? {} : { kind }), ...(find ? { find } : {}) }) };
      }));
      if (!alive) return;
      const rows = got.flatMap((g) => g.entries.map((n) => ({ ...n, dev: g.dev }))).sort((a, b) => b.at - a.at).slice(0, PAGE), next = { ...start };
      for (const n of rows) next[n.dev] = (next[n.dev] ?? 0) + 1;
      setError(""); setPage({ key, rows, next, total: got.reduce((n, g) => n + g.total, 0) });
    };
    const t = setTimeout(() => void run().catch((e) => { if (alive) setError((e as Error).message); }), find ? 250 : 0); // while typing, once
    return () => { alive = false; clearTimeout(t); };
  }, [key]);
  let day = "";
  return <>
    <Segmented label="Kind" value={kind} options={[["all", "All"], ["work", "Work"], ["behaviour", "Habits"], ["question", "Questions"]] as [Kind, string][]} onChange={setKind} />
    {error ? <Notice tone="danger">{error}</Notice> : !page ? <Spinner /> : !page.rows.length ? (find || kind !== "all" ? <None /> : <Empty icon="list" title="Nothing noted yet">Your work, your habits and questions you moved past are kept here.</Empty>) : <>
      <div class={"card learn-table lt-journal" + (page.key === key ? "" : " loading-old")}>{page.rows.map((n) => { const d = shortDay(n.at), first = d !== day, r = shown.find((x) => x.dev === n.dev && x.id === n.id); day = d;
        return <Row key={n.dev + n.id + n.at + n.kind + n.topic + n.text.slice(0, 20)} line={<><time class="lr-date">{first ? d : ""}</time><span class="lr-dim">{KIND[n.kind]}</span><b class="truncate">{n.work || n.topic}</b><span class="truncate lr-text">{n.text}</span><span class="truncate lr-dim lr-ws">{r?.ws}</span></>}>
          <p>{n.text}</p>
          <Foot note={[r?.ws, n.work && n.topic, n.reason, new Date(n.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })].filter(Boolean).join(" · ")}>
            {n.kind === "question" && <Button sm ghost icon="undo" onClick={() => ask(r, `Ask me again about “${n.topic}”: ${n.text}`)}>Pick up again</Button>}</Foot>
        </Row>; })}</div>
      <Pager at={starts.length - 1} size={PAGE} total={page.total} onChange={(to) => { if (page.key === key || to < starts.length - 1) setStarts(to < starts.length - 1 ? starts.slice(0, -1) : [...starts, page.next]); }} />
    </>}
  </>;
}

const ASPECT: Record<MentorTrait["aspect"], string> = { personality: "Personality", work: "How you work", understanding: "How you understand things", pattern: "Patterns" };
function You({ shown, ask, find, on, onSaved }: ListProps & { onSaved: () => void }) {
  const states = shown.map((r) => r.learning), all = allTraits(states), most = Math.max(1, ...all.map((t) => t.seen)), traits = all.filter((t) => has(find, t.name, t.text));
  const insights = [...new Map(allChecks(states).filter((c) => c.insight && has(find, c.insight, c.topic)).map((c) => [c.insight!, c])).values()];
  return <>
    {!all.length ? <Empty icon="user" title="Nothing noticed yet">Patterns in how you work and answer appear here.</Empty> : !traits.length && !insights.length ? <None /> : <div class="learn-flow">
      {(Object.keys(ASPECT) as MentorTrait["aspect"][]).map((a) => { const list = traits.filter((t) => t.aspect === a);
        return list.length > 0 && <Section key={a} title={ASPECT[a]}><Paged items={list} size={10} on={on} class="lt-traits">{(t) => <Row key={t.name} line={<><b class="truncate">{t.name}</b><span class="truncate lr-text">{t.text}</span>
          <span class="learn-track"><i style={{ width: (t.seen / most) * 100 + "%" }} /></span><span class="learn-num" title={`Seen ${t.seen} times`}>{t.seen}×</span></>}>
          <p>{t.text}</p>{t.evidence && <blockquote>{t.evidence}</blockquote>}
          <Foot note={`Last seen ${shortDay(t.at)}`}><Button sm ghost onClick={() => ask(shown.find((r) => r.learning.traits?.some((x) => learnerKey(x.name) === learnerKey(t.name))), `Forget what you noted about “${t.name}”. It’s not right because `)}>Not true</Button></Foot>
        </Row>}</Paged></Section>; })}
      {insights.length > 0 && <Section title="From your answers"><Paged items={insights} size={10} on={on} class="lt-insights">{(c) => <Row key={c.at + c.topic} line={<><span class="truncate">{c.insight}</span><time class="lr-date">{shortDay(c.at)}</time></>}><p>{c.insight}</p><Foot note={c.topic} /></Row>}</Paged></Section>}
    </div>}
    {!find && <Section title="Your goals">{shown.length === 1 ? <Goals key={shown[0]!.id} rec={shown[0]!} onSaved={onSaved} /> : <Paged items={shown} size={10} on={on} class="learn-rows">{(r) =>
      <button type="button" key={r.dev + r.id} class="learn-row" title="Edit" onClick={() => go(["learn"], { tab: "you", chat: r.id })}><b class="truncate">{r.title}</b><span class="truncate lr-text">{r.learning.profile.goal || "No goal set"}</span><Icon name="chevron-right" size={14} /></button>}</Paged>}</Section>}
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
  return <Card class="mentor-record learn-goals">
    {field("goal", "What I want to learn", "For example: understand how the sync protocol handles conflicts")}
    {field("preferences", "How I learn best", "For example: start from a real bug, keep hints small")}
    {field("reflection", "My reflection", "What feels solid? What still feels shaky?")}
    <div><Button primary disabled={saving || !Object.keys(edits).length} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button></div>
  </Card>;
}
