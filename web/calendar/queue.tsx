import type { AgentQueue, Job } from "../../shared/calendar.ts";
import { ago, api, toast, useLoad } from "../api.ts";
import { href } from "../router.ts";
import { Badge, Card, Disclosure, Empty, ErrorBox, IconButton, Notice, Spinner, type Tone } from "../ui.tsx";
import { type Directory, targetText } from "./directory.tsx";
import { ACTIVE, jobTime, time } from "./model.ts";

const STATE: Record<Job["state"], [string, Tone]> = {
  queued: ["queued", "neutral"], waiting: ["waiting", "warn"], delivering: ["starting", "accent"], running: ["running", "accent"],
  done: ["done", "ok"], failed: ["failed", "danger"], cancelled: ["cancelled", "neutral"],
};

/** One job: what it is, how it stands and why, and what you can do about it. Opens its conversation once it has one. */
export function JobRow({ j, sub, onChanged }: { j: Job; sub?: string; onChanged: () => void }) {
  const act = async (a: "cancel" | "retry" | "top") => {
    const r = await api<{ error?: string }>(`/api/queue/${j.id}/${a}`, "POST", {});
    if (!r.ok) toast(r.data?.error ?? "That did not work", true);
    onChanged();
  };
  const pending = j.state === "queued" || j.state === "waiting", ended = j.state === "failed" || j.state === "cancelled", [label, tone] = STATE[j.state];
  const when = pending ? `since ${ago(j.createdAt)}` : ago(j.state === "running" ? j.startedAt ?? j.createdAt : j.endedAt ?? j.createdAt);
  const why = j.lastError && j.state !== "done" && j.lastError !== label ? j.lastError + (j.state === "waiting" && j.attempts > 0 && j.nextTryAt > Date.now() ? `, next try ${time(j.nextTryAt)}` : "") : "";
  const main = <>
    <span class="cal-time">{time(jobTime(j))}</span>
    <span class="item-main"><span class="item-title">{j.title} <Badge tone={tone}>{label}</Badge></span><span class="item-sub">{[sub, when].filter(Boolean).join(" · ")}{why && <span class={j.state === "failed" ? "err-text" : ""}> · {why}</span>}</span></span>
  </>;
  return (
    <div class="item cal-row">
      {j.thread ? <a class="cal-main" href={href(["d", j.target.dev, "w", j.target.ws, "agent", "chat"], { t: j.thread })}>{main}</a> : <span class="cal-main">{main}</span>}
      {(pending || ended) && <span class="item-end">
        {pending && <><IconButton icon="chevron-up" label={`Run ${j.title} next`} onClick={() => void act("top")} /><IconButton icon="x" label={`Cancel ${j.title}`} onClick={() => void act("cancel")} /></>}
        {ended && <IconButton icon="refresh" label={`Run ${j.title} again`} onClick={() => void act("retry")} />}
      </span>}
    </div>
  );
}

const rank = (j: Job) => (j.state === "running" || j.state === "delivering" ? 0 : ACTIVE.has(j.state) ? 1 : 2);
/** Running first, then the waiting ones in the order they will run (as the server sent them), then what ended, newest first. */
export const ordered = (jobs: Job[]) => [...jobs].sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? jobTime(b) - jobTime(a) : 0));

/** Every agent's queue as one list: what runs and waits, in order, with what ended in the last day folded away. */
export function QueueView({ dir }: { dir: Directory }) {
  const q = useLoad(async () => { const r = await api<AgentQueue[]>("/api/queue"); if (!r.ok) throw new Error("failed to load the queues"); return r.data; }, [], 15_000, (e) => e.t === "cal" || e.t === "online");
  if (q.error) return <ErrorBox msg={q.error} retry={q.reload} />;
  if (!q.data) return <Spinner />;
  const jobs = q.data.flatMap((l) => l.jobs), active = ordered(jobs.filter((j) => ACTIVE.has(j.state))), ended = ordered(jobs.filter((j) => !ACTIVE.has(j.state)));
  const offline = [...new Set(q.data.filter((l) => !l.online && l.jobs.some((j) => ACTIVE.has(j.state))).map((l) => l.device))];
  if (!jobs.length) return <Card><Empty icon="stash" title="Nothing queued"><p class="small">When a task comes due it waits here until its agent is free.</p></Empty></Card>;
  const row = (j: Job) => <JobRow key={j.id} j={j} sub={targetText(dir, j.target)} onChanged={q.reload} />;
  return (
    <div class="stack cal-agenda">
      {offline.length > 0 && <Notice tone="warn">{offline.join(", ")} {offline.length > 1 ? "are" : "is"} offline: tasks for {offline.length > 1 ? "them" : "it"} wait up to a day.</Notice>}
      {active.length ? <div class="list">{active.map(row)}</div> : <p class="faint small">Nothing is running or waiting.</p>}
      {ended.length > 0 && <Disclosure title="Finished in the last day" meta={<span class="small">{ended.length}</span>}><div class="list">{ended.map(row)}</div></Disclosure>}
    </div>
  );
}
