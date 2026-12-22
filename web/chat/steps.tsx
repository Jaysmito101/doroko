import { useState } from "preact/hooks";
import { Icon, type IconName } from "../icons.tsx";
import { type Kind, type PlanItem, type Step, bareCommand, describe, editDiff, planOf, searchHits, summarize } from "./activity.ts";
import { Code, Diff, Json, Shell, isDiff } from "./highlight.tsx";

const ICON: Record<Kind, IconName> = { read: "file", search: "search", edit: "pencil", run: "terminal", web: "external", plan: "list", agent: "agent", tool: "tool" };
const pretty = (input: string) => { try { return JSON.stringify(JSON.parse(input), null, 2); } catch { return input; } };
const lines = (s: string) => s.replace(/\n$/, "").split("\n");
/** Where a file reference goes: the workspace's file viewer, at a line when there is one. */
export type FileLink = (path: string, line?: number) => string;
const SHOWN = 60;

/** What a step answered. A diff in diff colours; a long answer shows its start, the rest on request; failing lines stand out. */
function Output({ text, err }: { text: string; err: boolean }) {
  const [all, setAll] = useState(false);
  if (isDiff(text) && !err) return <pre class="step-out"><Diff text={text} /></pre>;
  const ls = lines(text), cut = !all && ls.length > SHOWN, shown = cut ? ls.slice(0, SHOWN) : ls;
  return <>
    <pre class={err ? "step-out failed" : "step-out"}>{shown.map((l, i) => <span key={i} class={/\b(error|fail(ed|ing|ure)?|exception|panic|✗|✖)\b/i.test(l) ? "ol-bad" : /\b(pass(ed|ing)?|ok|success(ful)?|✓|✔)\b/i.test(l) ? "ol-good" : undefined}>{l}{"\n"}</span>)}</pre>
    {cut && <button type="button" class="step-more" onClick={() => setAll(true)}>Show all {ls.length} lines</button>}
  </>;
}

/** A plan as a checklist: done, in progress, still to do. */
export function PlanList({ items }: { items: PlanItem[] }) {
  return <ul class="plan-list">{items.map((it, i) => (
    <li key={i} class={"plan-item " + it.state}><span class="plan-box" aria-hidden="true">{it.state === "done" && <Icon name="check" size={12} />}{it.state === "doing" && <i />}</span>
      <span class="sr-only">{it.state === "done" ? "Done: " : it.state === "doing" ? "In progress: " : "To do: "}</span>{it.text}</li>
  ))}</ul>;
}

/** What a step carried: an edit as before and after, a command as in a terminal, a plan as a checklist, search results as links. */
function StepBody({ s, kind, full, link }: { s: Step; kind: Kind; full: string; link?: FileLink }) {
  const diffs = kind === "edit" ? editDiff(s.input) : null;
  if (diffs) return (
    <div class="step-body">
      {diffs.map((d, n) => <pre class="step-diff" key={n}>{d.before && lines(d.before).map((l, i) => <span class="del" key={"d" + i}><Code text={l} />{"\n"}</span>)}{lines(d.after).map((l, i) => <span class="add" key={"a" + i}><Code text={l} />{"\n"}</span>)}</pre>)}
      {s.status === "error" && s.output && <pre class="step-err">{s.output}</pre>}
    </div>
  );
  const plan = kind === "plan" ? planOf(s.input) : null;
  if (plan) return <div class="step-body"><PlanList items={plan} /></div>;
  const hits = kind === "search" && link && s.status === "ok" ? searchHits(s.output) : [];
  return (
    <div class="step-body">
      {kind === "run" ? <>
        <pre class="step-cmd"><b class="step-prompt">$ </b><Shell text={full} /></pre>
        {s.output && <Output text={s.output} err={s.status === "error"} />}
      </> : <>
        {s.input && s.input !== "{}" && <pre><Json text={pretty(bareCommand(s.input))} /></pre>}
        {hits.length > 0 ? <ul class="hits">{hits.slice(0, 200).map((h, i) => (
          <li key={i}><a href={link!(h.path, h.line)}><span class="mono">{h.path}{h.line ? `:${h.line}` : ""}</span>{h.text && <span class="hit-text truncate">{h.text}</span>}</a></li>
        ))}{hits.length > 200 && <li class="faint xs">{hits.length - 200} more</li>}</ul>
          : s.output && <Output text={s.output} err={s.status === "error"} />}
      </>}
      {!s.output && s.status !== "running" && <p class="faint xs">No output.</p>}
    </div>
  );
}

/** One thing the agent did, as a sentence ("Read src/auth.ts"); opens to what went in and came out. */
export function StepRow({ s, root, link }: { s: Step; root?: string; link?: FileLink }) {
  const [open, setOpen] = useState(false);
  const d = describe(s, root);
  const file = (d.kind === "read" || d.kind === "edit") && d.mono && link && !/^(\/|[A-Za-z]:)/.test(d.target) ? link(d.target) : undefined;
  return (
    <div class={"step step-" + s.status}>
      <button type="button" class="step-head" aria-expanded={open} title={d.full || undefined} onClick={() => setOpen(!open)}>
        <span class="step-ico"><Icon name={s.status === "error" ? "x" : ICON[d.kind]} size={14} /></span>
        <span class="step-text truncate"><span class="step-verb">{d.verb}</span>{d.target && <> <span class={d.mono ? "step-target mono" : "step-target"}>{d.target}</span></>}</span>
        {s.status === "error" && <span class="step-failed">failed</span>}
        <Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
      </button>
      {file && <a class="step-open" href={file} title={`Open ${d.target}`} aria-label={`Open ${d.target}`}><Icon name="external" size={13} /></a>}
      {open && <StepBody s={s} kind={d.kind} full={d.full} link={link} />}
    </div>
  );
}

/**
 * A run of steps. One or two are simply listed. More fold into what they amount to ("Read 5 files, edited 2 files"); while they are still
 * happening, the latest one shows below that line, so you see it move without the list pushing the conversation away.
 */
export function Steps({ steps, live, root, link }: { steps: Step[]; live: boolean; root?: string; link?: FileLink }) {
  const [open, setOpen] = useState(false);
  const failed = steps.filter((s) => s.status === "error").length, last = steps[steps.length - 1]!;
  if (steps.length <= 2) return <div class="steps">{steps.map((s) => <StepRow key={s.id} s={s} root={root} link={link} />)}</div>;
  return (
    <div class="steps">
      <button type="button" class="steps-sum" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
        <span class="truncate">{summarize(steps, root)}</span>
        {failed > 0 && <span class="step-failed">{failed} failed</span>}
      </button>
      {open ? <div class="steps-line">{steps.map((s) => <StepRow key={s.id} s={s} root={root} link={link} />)}</div> : live && <div class="steps-line"><StepRow key={last.id} s={last} root={root} link={link} /></div>}
    </div>
  );
}
