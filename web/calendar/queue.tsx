import type { Job } from "../../shared/calendar.ts";
import { ago, toast } from "../api.ts";
import { jobAction } from "./devices.ts";
import { href } from "../router.ts";
import { Badge, Card, Disclosure, Empty, IconButton, Notice, Spinner, type Tone } from "../ui.tsx";
import { type Directory, targetText } from "./directory.tsx";
import { ACTIVE, jobTime, time } from "./model.ts";

const STATE: Record<Job["state"], [string, Tone]> = {
  queued: ["queued", "neutral"], waiting: ["waiting", "warn"], delivering: ["starting", "accent"], running: ["running", "accent"],
  done: ["done", "ok"], failed: ["failed", "danger"], cancelled: ["cancelled", "neutral"],
};

/** One job: what it is, how it stands and why, and what you can do about it. Opens its conversation once it has one. */
export function JobRow({ j, sub, onChanged }: { j: Job; sub?: string; onChanged: () => void }) {
  const act = async (a: "cancel" | "retry" | "top") => {
    try { await jobAction(j, a); } catch (e) { toast((e as Error).message, true); }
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
/** Running first, then the waiting ones in the order they will run (as the device sent them), then what ended, newest first. */
export const ordered = (jobs: Job[]) => [...jobs].sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? jobTime(b) - jobTime(a) : 0));

/** Every agent's queue as one list: what runs and waits, in order, with what ended in the last day folded away. */
export function QueueView({ dir, jobs: all, stale, onChanged }: { dir: Directory; jobs: Job[] | null; stale: string[]; onChanged: () => void }) {
  if (!all) return <Spinner />;
  const jobs = all.filter((j) => ACTIVE.has(j.state) || Date.now() - (j.endedAt ?? j.createdAt) < 86400_000);
  const active = ordered(jobs.filter((j) => ACTIVE.has(j.state))), ended = ordered(jobs.filter((j) => !ACTIVE.has(j.state)));
  const offline = [...new Set(jobs.filter((j) => ACTIVE.has(j.state) && stale.includes(j.target.dev)).map((j) => dir.devices.find((d) => d.id === j.target.dev)?.name ?? "a device"))];
  if (!jobs.length) return <Card><Empty icon="stash" title="Nothing queued"><p class="small">When a task comes due it waits here until its agent is free.</p></Empty></Card>;
  const row = (j: Job) => <JobRow key={j.id} j={j} sub={targetText(dir, j.target)} onChanged={onChanged} />;
  return (
    <div class="stack cal-agenda">
      {offline.length > 0 && <Notice tone="warn">{offline.join(", ")} {offline.length > 1 ? "are" : "is"} offline: showing what {offline.length > 1 ? "they" : "it"} last reported; tasks wait there.</Notice>}
      {active.length ? <div class="list">{active.map(row)}</div> : <p class="faint small">Nothing is running or waiting.</p>}
      {ended.length > 0 && <Disclosure title="Finished in the last day" meta={<span class="small">{ended.length}</span>}><div class="list">{ended.map(row)}</div></Disclosure>}
    </div>
  );
}
