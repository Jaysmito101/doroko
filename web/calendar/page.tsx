import { useEffect, useState } from "preact/hooks";
import type { CalEvent, Job } from "../../shared/calendar.ts";
import { toast } from "../api.ts";
import { legacyTasks, moveLegacy, useSchedules } from "./devices.ts";
import { Icon } from "../icons.tsx";
import { usePageTitle } from "../prefs.ts";
import { go } from "../router.ts";
import { Badge, Button, Card, Disclosure, Empty, Header, IconButton, Notice, Segmented, Spinner } from "../ui.tsx";
import { type Directory, targetText, useDirectory } from "./directory.tsx";
import { type Draft, EventEditor, editDraft, newDraft } from "./editor.tsx";
import { ACTIVE, addDays, dayKey, dayLabel, everyText, history, monthGrid, startOfDay, time, upcoming } from "./model.ts";
import { JobRow, QueueView, ordered } from "./queue.tsx";

type Data = { events: CalEvent[]; jobs: Job[] };
/** The agenda lists a week day by day (a daily task would fill a longer one); anything further is under Later. */
const AHEAD_DAYS = 7;

/**
 * The account calendar (#/calendar): agent tasks on every device.
 *   Agenda  what runs now and what is next, day by day
 *   Month   the same on a month grid, with what already ran
 *   Queue   what is running or waiting, and what just finished
 */
export function CalendarPage({ view }: { view: string }) {
  usePageTitle("Calendar");
  const dir = useDirectory();
  const cal = useSchedules(dir); // each device's own calendar, over its direct encrypted channel (cached here for when it is offline)
  const [edit, setEdit] = useState<Draft | null>(null);
  const [legacy, setLegacy] = useState(0), [moving, setMoving] = useState(false);
  useEffect(() => { void legacyTasks().then((t) => setLegacy(t.length)).catch(() => {}); }, []);
  const move = async () => {
    setMoving(true);
    try {
      const r = await moveLegacy(await legacyTasks());
      toast(r.left ? `Moved ${r.moved}; ${r.left} wait for their devices to be online and authorized` : `Moved ${r.moved} task${r.moved === 1 ? "" : "s"} to your devices`, r.left > 0);
      setLegacy(r.left); void cal.reload();
    } catch (e) { toast((e as Error).message, true); }
    setMoving(false);
  };
  const current = view === "month" || view === "queue" ? view : "agenda";
  const waiting = cal.data?.jobs.filter((j) => ACTIVE.has(j.state)).length ?? 0;
  const props = cal.data && { data: cal.data, dir, onEdit: setEdit, onChanged: () => void cal.reload() };
  return (
    <>
      <Header title="Calendar"><Button sm primary icon="plus" onClick={() => setEdit(newDraft())}>Task</Button></Header>
      <div class="page cal-page">
        <Segmented value={current} options={[["agenda", "Agenda"], ["month", "Month"], ["queue", waiting ? `Queue (${waiting})` : "Queue"]]} onChange={(v) => go(["calendar"], v === "agenda" ? undefined : { view: v })} label="Calendar view" />
        {legacy > 0 && <Notice tone="warn" action={<Button sm disabled={moving} onClick={() => void move()}>{moving ? "Moving…" : "Move them"}</Button>}>
          {legacy} task{legacy === 1 ? " is" : "s are"} still stored on the server from before. Tasks now live on the device that runs them: move them there (the server's copies are then deleted).</Notice>}
        {cal.stale.length > 0 && current !== "queue" && <p class="faint xs">{cal.stale.map((id) => dir.devices.find((d) => d.id === id)?.name ?? id).join(", ")}: offline, showing what it last reported.</p>}
        {current === "queue" ? <QueueView dir={dir} jobs={cal.data?.jobs ?? null} stale={cal.stale} onChanged={() => void cal.reload()} />
          : !props ? <Spinner /> : current === "month" ? <Month {...props} /> : <Agenda {...props} />}
      </div>
      {edit && <EventEditor dir={dir} draft={edit} onClose={() => setEdit(null)} onSaved={() => void cal.reload()} />}
    </>
  );
}

type ViewProps = { data: Data; dir: Directory; onEdit: (d: Draft) => void; onChanged: () => void };

function EventRow({ e, at, count = 1, when, dir, onEdit }: { e: CalEvent; at?: number; count?: number; when?: string; dir: Directory; onEdit: (d: Draft) => void }) {
  return (
    <button type="button" class="item cal-row" onClick={() => onEdit(editDraft(e))}>
      <span class="cal-main">
        <span class="cal-time">{at ? time(at) : "–"}</span>
        <span class="item-main"><span class="item-title">{e.title}</span><span class="item-sub">{[when, targetText(dir, e.target), e.every && everyText(e.every)].filter(Boolean).join(" · ")}</span></span>
        {e.context && <span title={`Shares “${e.context.title}” as context`}><Icon name="attach" size={14} class="faint" /></span>}
        {e.createdBy === "agent" && <Badge tone="accent">agent</Badge>}
        {count > 1 && <Badge>×{count}</Badge>}
      </span>
    </button>
  );
}

function Agenda({ data, dir, onEdit, onChanged }: ViewProps) {
  const active = ordered(data.jobs.filter((j) => ACTIVE.has(j.state)));
  const horizon = addDays(startOfDay(Date.now()), AHEAD_DAYS), days = upcoming(data.events, 0, horizon); // an overdue one shows until it is queued
  const later = data.events.filter((e) => e.enabled && e.nextAt !== null && e.nextAt >= horizon), paused = data.events.filter((e) => !e.enabled);
  if (!active.length && !days.size && !later.length && !paused.length) return (
    <Card><Empty icon="calendar" title="Nothing planned">
      <p class="small">Give an agent work for later: a nightly check, a morning summary, or a review when the build is done. Agents can plan their own follow-ups here too.</p>
      <Button primary icon="plus" onClick={() => onEdit(newDraft())}>Schedule a task</Button>
    </Empty></Card>
  );
  return (
    <div class="stack cal-agenda">
      {active.length > 0 && <section><h2 class="cal-day">Now</h2><div class="list">{active.map((j) => <JobRow key={j.id} j={j} sub={targetText(dir, j.target)} onChanged={onChanged} />)}</div></section>}
      {[...days].sort(([a], [b]) => a.localeCompare(b)).map(([k, slots]) => (
        <section key={k}><h2 class="cal-day">{dayLabel(slots[0]!.at)}</h2><div class="list">{slots.map((s) => <EventRow key={s.event.id} e={s.event} at={s.at} count={s.count} dir={dir} onEdit={onEdit} />)}</div></section>
      ))}
      {later.length + paused.length > 0 && <Disclosure title="Later and paused" meta={<span class="small">{later.length + paused.length}</span>}>
        <div class="list">
          {later.map((e) => <EventRow key={e.id} e={e} at={e.nextAt!} when={dayLabel(e.nextAt!)} dir={dir} onEdit={onEdit} />)}
          {paused.map((e) => <EventRow key={e.id} e={e} when={e.paused ? `paused: ${e.paused}` : "paused"} dir={dir} onEdit={onEdit} />)}
        </div>
      </Disclosure>}
    </div>
  );
}

function Month({ data, dir, onEdit, onChanged }: ViewProps) {
  const now = Date.now(), today = dayKey(now);
  const [month, setMonth] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [day, setDay] = useState(() => startOfDay(now));
  const weeks = monthGrid(month.y, month.m), cells = weeks.flat();
  const planned = upcoming(data.events, cells[0]!, addDays(cells.at(-1)!, 1)), past = history(data.jobs);
  const move = (n: number) => {
    const d = new Date(month.y, month.m + n, 1);
    setMonth({ y: d.getFullYear(), m: d.getMonth() });
    setDay(dayKey(d).slice(0, 7) === today.slice(0, 7) ? startOfDay(now) : d.getTime()); // back on this month: today, else its first day
  };
  const slots = planned.get(dayKey(day)) ?? [], ran = past.get(dayKey(day)) ?? [];
  return (
    <div class="cal-month">
      <div>
        <div class="row cal-month-head">
          <IconButton icon="chevron-left" label="Previous month" onClick={() => move(-1)} />
          <h2 aria-live="polite">{new Date(month.y, month.m, 1).toLocaleDateString([], { month: "long", year: "numeric" })}</h2>
          <IconButton icon="chevron-right" label="Next month" onClick={() => move(1)} />
        </div>
        <div class="cal-grid">
          {weeks[0]!.map((d) => <span class="cal-wd" key={d}>{new Date(d).toLocaleDateString([], { weekday: "short" })}</span>)}
          {cells.map((d) => {
            const k = dayKey(d), next = planned.get(k) ?? [], done = past.get(k) ?? [], bad = done.some((j) => j.state === "failed");
            const chips = [...next.map((s) => ({ text: s.event.title, tone: "" })), ...done.map((j) => ({ text: j.title, tone: j.state === "failed" ? " bad" : " done" }))];
            const shown = chips.length > 3 ? 2 : 3;
            return (
              <button type="button" key={k} class={"cal-cell" + (new Date(d).getMonth() !== month.m ? " out" : "") + (k === today ? " today" : "")} aria-pressed={k === dayKey(day)} onClick={() => setDay(d)}
                aria-label={`${new Date(d).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}${next.length ? `, ${next.length} planned` : ""}${done.length ? `, ${done.length} ran` : ""}${bad ? ", with failures" : ""}`}>
                <b>{new Date(d).getDate()}</b>
                <span class="cal-dots" aria-hidden="true">{next.length > 0 && <i />}{done.length > 0 && <i class={bad ? "bad" : "done"} />}</span>
                <span class="cal-chips" aria-hidden="true">{chips.slice(0, shown).map((c, i) => <span key={i} class={"cal-chip" + c.tone}>{c.text}</span>)}{chips.length > shown && <span class="faint xs">+{chips.length - shown} more</span>}</span>
              </button>
            );
          })}
        </div>
      </div>
      <section class="stack tight">
        <div class="row">
          <h2 class="cal-day">{dayLabel(day)}</h2>
          {addDays(day, 1) > now && <Button sm icon="plus" onClick={() => onEdit(newDraft(day > now ? { at: new Date(day).setHours(9, 0, 0, 0) } : {}))}>Task</Button>}
        </div>
        {slots.length + ran.length === 0 ? <p class="faint small">Nothing on this day.</p> : <div class="list">
          {slots.map((s) => <EventRow key={s.event.id} e={s.event} at={s.at} count={s.count} dir={dir} onEdit={onEdit} />)}
          {ran.map((j) => <JobRow key={j.id} j={j} sub={targetText(dir, j.target)} onChanged={onChanged} />)}
        </div>}
      </section>
    </div>
  );
}
