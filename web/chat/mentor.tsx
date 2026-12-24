import { useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { MentorProfile, MentorState, MentorTopic } from "../../shared/agentchat.ts";
import { Icon } from "../icons.tsx";
import { useFlag } from "../prefs.ts";
import { rpc, toast } from "../api.ts";
import { Badge, Button, Card, Empty, Field, Section, Segmented, Sheet, Stat, Stats } from "../ui.tsx";

export const useMentorDefault = () => useFlag("mentor", false);

export function MentorSettings() {
  const [enabled, setEnabled] = useMentorDefault();
  return <Section title="Conversations">
    <Card><div class="row">
      <div>
        <div class="card-title">Mentor Mode</div>
        <div class="faint small">Start new chats in this browser with a tutor. Your mentor makes sure you know what you want, challenges assumptions, and either guides you or does the work once you approve its plan. Once enabled for a thread, it stays on.</div>
      </div>
      <Button sm aria-label="Mentor Mode for new chats" aria-pressed={enabled} class={enabled ? "btn-on" : ""} onClick={() => setEnabled(!enabled)}>{enabled ? "On" : "Off"}</Button>
    </div></Card>
  </Section>;
}

const stages = { explore: "Exploring", explain: "Explain it", practice: "Try it", review: "Refresher", complete: "Demonstrated" };
const ratings = ["Not rated", "Misconception", "Partial", "Explains it", "Applies it", "Transfers it"];
const isOpen = (t: MentorTopic) => t.phase !== "explore" && t.phase !== "complete";
// A cached conversation may still hold the record from before profiles.
const topicsOf = (s?: MentorState) => Array.isArray(s?.topics) ? s.topics : [];
const day = (at: number) => at ? new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "Earlier";

/** The question waiting for an answer in this thread, most recent first. */
export const openCheck = (state: MentorState | undefined, thread: string) => topicsOf(state).find(t => t.thread === thread && isOpen(t));

function Rating({ value = 0 }: { value?: number }) {
  return <span class="mentor-rating" role="img" aria-label={value ? `Rated ${value} of 5: ${ratings[value]}` : ratings[0]}>
    {[1, 2, 3, 4, 5].map(n => <i key={n} class={n <= value ? "on" : ""} />)}<span>{ratings[value]}</span>
  </span>;
}

type Props = {
  devId: string; threadId: string; state?: MentorState; onSaved: () => void;
  running?: boolean; onGo?: (text: string) => void;
  onVisit: (thread: string) => void; onAsk?: (text: string) => void;
};

export function MentorProgress(p: Props) {
  const [open, setOpen] = useState(false);
  const topics = topicsOf(p.state);
  const now = openCheck(p.state, p.threadId) ?? topics.find(t => t.thread === p.threadId) ?? topics[0];
  const waiting = topics.filter(isOpen).length;
  const brief = p.state?.briefs?.find(b => b.thread === p.threadId);
  return <>
    <button type="button" class="mentor-progress" onClick={() => setOpen(true)} aria-label="Mentor Mode: your learning profile">
      <Icon name="mentor" size={17} />
      <strong>Mentor Mode</strong>
      <span class="truncate">{brief?.approved ? `Agreed work · ${brief.task}` : now ? `${stages[now.phase]} · ${now.topic}` : "Your profile"}</span>
      {waiting > 0 && <b class="mentor-count" title="Open questions" aria-label={`${waiting} open`}>{waiting}</b>}
      <Icon name="chevron-right" size={14} />
    </button>
    {brief && !brief.approved && !p.running && p.onGo && <div class="mentor-brief" role="group" aria-label={`Plan for ${brief.task}`}>
      <b>{brief.task}</b>
      <dl><dt>You want</dt><dd>“{brief.want}”</dd><dt>Plan</dt><dd>{brief.plan}</dd><dt>Done when</dt><dd>{brief.done}</dd></dl>
      <div class="mentor-brief-actions">
        <Button sm primary onClick={() => p.onGo!("Go ahead.")}>Go ahead</Button>
        {p.onAsk && <Button sm onClick={() => p.onAsk!("Change the plan: ")}>Change it</Button>}
        <span class="faint small">Lets the agent edit files and run commands for this.</span>
      </div>
    </div>}
    {open && <Sheet title="Your learning" large scrollable onClose={() => setOpen(false)}>
      <Profile {...p} onVisit={id => { setOpen(false); p.onVisit(id); }} onAsk={p.onAsk && (text => { setOpen(false); p.onAsk!(text); })} />
    </Sheet>}
  </>;
}

type Tab = "now" | "skills" | "checks" | "journal" | "me";
const kinds = { behaviour: "Habit", work: "Work", question: "Question" };
const aspects = { personality: "Personality", work: "How you work", understanding: "How you understand things", pattern: "Patterns" };
const TABS: [Tab, string][] = [["now", "Now"], ["skills", "Skills"], ["checks", "Checks"], ["journal", "Journal"], ["me", "Profile"]];

function Profile({ devId, threadId, state, onSaved, onVisit, onAsk }: Props) {
  const [tab, setTab] = useState<Tab>("now");
  const saved: MentorProfile = state?.profile ?? { goal: "", preferences: "", reflection: "" };
  const [edits, setEdits] = useState<Partial<MentorProfile>>({}), [saving, setSaving] = useState(false);
  const topics = topicsOf(state), checks = Array.isArray(state?.checks) ? state.checks : [];
  const active = topics.filter(t => t.phase !== "complete");
  const skills = topics.filter(t => t.demonstrated || t.last).sort((a, b) => (b.last?.rating ?? 0) - (a.last?.rating ?? 0));
  const rated = topics.filter(t => t.last);
  const level = rated.length ? rated.reduce((n, t) => n + t.last!.rating, 0) / rated.length : 0;
  const works = [...new Set(active.map(t => t.work))];
  const notes = state?.notes ?? [];
  const traits = state?.traits ?? [];
  const insights = [...new Map([
    ...checks.filter(c => c.insight).map(c => ({ text: c.insight!, topic: c.topic, at: c.at })),
  ].sort((a, b) => b.at - a.at).map(n => [n.text, n])).values()];

  const save = async () => {
    setSaving(true);
    try {
      await rpc(devId, "chat.mentorProfile", { thread: threadId, ...saved, ...edits });
      setEdits({}); onSaved(); toast("Profile saved");
    } catch (e) { toast((e as Error).message, true); }
    setSaving(false);
  };
  const field = (k: keyof MentorProfile, label: string, placeholder: string): ComponentChildren =>
    <Field label={label} id={"mentor-" + k}>
      <textarea id={"mentor-" + k} rows={3} maxLength={500} placeholder={placeholder} value={edits[k] ?? saved[k]}
        onInput={e => { const value = e.currentTarget.value; setEdits(d => ({ ...d, [k]: value })); }} />
    </Field>;

  return <div class="mentor-record">
    <Stats>
      <Stat label="Average rating">{level ? `${level.toFixed(1)} / 5` : "Not rated"}</Stat>
      <Stat label="Demonstrated">{topics.filter(t => t.demonstrated).length}</Stat>
      <Stat label="Learning">{active.length}</Stat>
      <Stat label="Open questions">{topics.filter(isOpen).length}</Stat>
    </Stats>
    <Segmented label="Learning profile" value={tab} options={TABS} onChange={setTab} />

    {tab === "now" && (active.length ? works.map(work => <section key={work} class="mentor-group">
      <h3>{work || "General"}</h3>
      {active.filter(t => t.work === work).map(t => <Card key={t.topic} class="mentor-topic">
        <div class="mentor-line"><b>{t.topic}</b><Badge tone={t.hold ? "danger" : isOpen(t) ? "warn" : "neutral"}>{t.hold ? "Stop and check" : stages[t.phase]}</Badge></div>
        {t.feedback && <p>{t.feedback}</p>}
        {t.question && <div class="mentor-question"><strong>Your turn</strong><p>{t.question}</p></div>}
        <div class="mentor-line faint small">
          <span>{day(t.at)}{t.attempts > 0 && ` · ${t.attempts} checked ${t.attempts === 1 ? "answer" : "answers"}`}</span>
          {t.thread === threadId && isOpen(t) && onAsk && <Button sm ghost onClick={() => onAsk(`Skip the question on “${t.topic}” for now.`)}>Skip</Button>}
          {t.thread !== threadId && <Button sm ghost icon="thread" onClick={() => onVisit(t.thread)}>Open thread</Button>}
        </div>
      </Card>)}
    </section>) : <Empty icon="mentor" title="Nothing in progress">Topics you work on with your mentor appear here, from every Mentor Mode thread of this conversation.</Empty>)}

    {tab === "skills" && (skills.length ? skills.map(t => <Card key={t.topic} class="mentor-topic">
      <div class="mentor-line"><b>{t.topic}</b><Rating value={t.last?.rating} /></div>
      <p>{t.demonstrated?.feedback ?? t.last?.feedback}</p>
      {t.demonstrated && t.phase !== "complete" && <p class="mentor-gap">A later check is open: {t.feedback}</p>}
      <div class="mentor-line faint small">
        <span>{t.demonstrated ? `Demonstrated · ${day(t.demonstrated.at)}` : `Still learning · ${day(t.at)}`}{t.work && ` · ${t.work}`}</span>
        {onAsk && t.phase === "complete" && <Button sm ghost icon="refresh" onClick={() => onAsk(`Test me on “${t.topic}” with a situation I haven’t seen yet.`)}>Retest me</Button>}
      </div>
    </Card>) : <Empty icon="check" title="No skills checked yet">Explain an idea in your own words, then apply it yourself. Your rating shows up here.</Empty>)}

    {tab === "checks" && (checks.length ? checks.map(c => <Card key={c.topic + c.at} class="mentor-topic">
      <div class="mentor-line"><b>{c.topic}</b><Rating value={c.rating} /></div>
      <blockquote>{c.evidence}</blockquote>
      <p>{c.feedback}</p>
      <span class="faint small">{day(c.at)}{c.result === "recall" && " · Refresher"}</span>
    </Card>) : <Empty icon="history" title="No checks yet">Each rating is listed with the words of yours it was based on.</Empty>)}

    {tab === "journal" && (notes.length ? notes.map((n, i) => <Card key={n.at + ":" + i} class="mentor-topic">
      <div class="mentor-line"><b>{n.work || n.topic}</b><Badge>{n.reason ? `Question · ${n.reason}` : kinds[n.kind]}</Badge></div>
      <p>{n.text}</p>
      <div class="mentor-line faint small">
        <span>{day(n.at)}{n.work && ` · ${n.topic}`}</span>
        {n.kind === "question" && onAsk && <Button sm ghost icon="undo" onClick={() => onAsk(`Ask me again about “${n.topic}”: ${n.text}`)}>Pick up again</Button>}
      </div>
    </Card>) : <Empty icon="list" title="Nothing noted yet">Your work, your habits and questions you moved past are kept here.</Empty>)}

    {tab === "me" && <>
      {field("goal", "What I want to learn", "For example: understand how the sync protocol handles conflicts")}
      {field("preferences", "How I learn best", "For example: start from a real bug, keep hints small")}
      {field("reflection", "My reflection", "What feels solid? What still feels shaky?")}
      <div><Button primary disabled={saving || !Object.keys(edits).length} onClick={() => void save()}>{saving ? "Saving…" : "Save profile"}</Button></div>
      <section class="mentor-group">
        <h3>What your mentor noticed</h3>
        {(Object.keys(aspects) as (keyof typeof aspects)[]).map(a => { const list = traits.filter(t => t.aspect === a); return list.length > 0 && <div key={a} class="mentor-group">
          <span class="faint small">{aspects[a]}</span>
          {list.map(t => <div key={t.name} class="mentor-insight">
            <div class="mentor-line"><b>{t.name}</b><span class="faint small">Seen {t.seen}×</span></div>
            <p>{t.text}</p>
            {t.evidence && <blockquote>{t.evidence}</blockquote>}
            <div class="mentor-line faint small"><span>{day(t.at)}</span>
              {onAsk && <Button sm ghost onClick={() => onAsk(`Forget what you noted about “${t.name}”. It’s not right because `)}>Not true</Button>}</div>
          </div>)}
        </div>; })}
        {insights.length ? insights.map(c => <div key={c.text} class="mentor-insight"><p>{c.text}</p><span class="faint small">{c.topic} · {day(c.at)}</span></div>)
          : !traits.length && <p class="faint small">Patterns in how you work and answer appear here.</p>}
      </section>
      <p class="faint small">One profile covers every Mentor Mode thread in this conversation. Mentors in your other conversations on this device can read it too. Ratings are your mentor’s judgement of your own replies. Mentor Mode cannot be turned off here.</p>
    </>}
  </div>;
}
