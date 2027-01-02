import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Icon, type IconName } from "../icons.tsx";
import { type Kind, type PlanItem, type Step, argsOf, describe, duration, editDiff, ends, exitOf, kindOf, numbered, outcome, planOf, searchHits, summarize, took } from "./activity.ts";
import { Code, Diff, Json, Shell, isDiff } from "./highlight.tsx";
import { MediaThumb } from "./bridgeblocks.tsx";
import { toast } from "../api.ts";
import { Button } from "../ui.tsx";

const ICON: Record<Kind, IconName> = { read: "file", search: "search", edit: "pencil", run: "terminal", web: "external", plan: "list", agent: "agent", tool: "tool" };
const lines = (s: string) => s.replace(/\n$/, "").split("\n");
/** Where a file reference goes: the workspace's file viewer, at a line when there is one. */
export type FileLink = (path: string, line?: number) => string;

const tone = (l: string) => /\b[1-9]\d* fail|\b(error|failed|failure|exception|panic)\b|[✗✖]/i.test(l) ? "ol-bad" : /\b[1-9]\d* pass|\b(passed|success(ful)?)\b|[✓✔]/i.test(l) ? "ol-good" : undefined;
const Lines = ({ of }: { of: string[] }) => <>{of.map((l, i) => <span key={i} class={tone(l)}>{l}{"\n"}</span>)}</>;
/** What a step answered. A diff in diff colours; a long answer shows its start and its end, the rest on request; failing lines stand out. */
function Output({ text, err }: { text: string; err?: boolean }) {
  const [all, setAll] = useState(false);
  if (isDiff(text) && !err) return <pre class="step-out"><Diff text={text} /></pre>;
  const ls = lines(text), { head, skipped, tail } = all ? { head: ls, skipped: 0, tail: [] } : ends(ls, 5, 11);
  return <pre class={err ? "step-out failed" : "step-out"}><Lines of={head} />
    {skipped > 0 && <button type="button" class="step-more" onClick={() => setAll(true)}>Show {skipped} more lines</button>}<Lines of={tail} /></pre>;
}

function Copy({ text, label }: { text: string; label: string }) {
  return <button type="button" class="step-copy" aria-label={label} title={label} onClick={() => navigator.clipboard.writeText(text).then(() => toast("Copied"), () => toast("Could not copy", true))}><Icon name="copy" size={13} /></button>;
}

/** A plan as a checklist: done, in progress, still to do. */
export function PlanList({ items }: { items: PlanItem[] }) {
  return <ul class="plan-list">{items.map((it, i) => (
    <li key={i} class={"plan-item " + it.state}><span class="plan-box" aria-hidden="true">{it.state === "done" && <Icon name="check" size={12} />}{it.state === "doing" && <i />}</span>
      <span class="sr-only">{it.state === "done" ? "Done: " : it.state === "doing" ? "In progress: " : "To do: "}</span>{it.text}</li>
  ))}</ul>;
}

/** A command as in a terminal: what it is for, the command, what it printed. */
function Terminal({ s, full, about }: { s: Step; full: string; about?: string }) {
  const { code, rest } = exitOf(s.output), failed = s.status === "error";
  return <div class={"term" + (failed ? " bad" : "")}>
    <div class="term-bar"><span class="truncate">{about || "Terminal"}</span><span class={failed ? "step-failed" : "faint"}>{s.status === "running" ? "running" : failed ? (code ? `exit ${code}` : "failed") : "done"}</span><Copy text={full} label="Copy command" /></div>
    <pre class="step-cmd"><b class="step-prompt">$ </b><Shell text={full} /></pre>
    {rest.trim() ? <Output text={rest} err={failed} /> : s.status !== "running" && <p class="term-none faint xs">Printed nothing</p>}
  </div>;
}

/** Arguments by name instead of raw JSON. */
function Args({ input, skip = [] }: { input: string; skip?: string[] }) {
  if (!input || input === "{}") return null;
  const args = argsOf(input)?.filter(([k]) => !skip.includes(k));
  if (!args) return <pre>{input}</pre>;
  return args.length ? <dl class="args">{args.map(([k, v]) => <div key={k}><dt>{k.replace(/_/g, " ")}</dt><dd>{/^[[{]/.test(v) ? <Json text={v} /> : v}</dd></div>)}</dl> : null;
}

/** What a step carried: an edit as before and after, a command as in a terminal, a file with its line numbers, a plan as a checklist, search results as links. */
function StepBody({ s, kind, full, about, link }: { s: Step; kind: Kind; full: string; about?: string; link?: FileLink }) {
  const err = s.status === "error", out = s.output && <Output text={s.output} err={err} />;
  let body: ComponentChildren;
  const diffs = kind === "edit" ? editDiff(s.input) : null, plan = kind === "plan" ? planOf(s.input) : null, file = kind === "read" ? numbered(s.output) : null;
  if (kind === "run") body = <Terminal s={s} full={full} about={about} />;
  else if (diffs) body = <>
    {diffs.map((d, n) => <pre class="step-diff" key={n}>
      {d.before && <Code file={full} text={d.before.replace(/\n$/, "")} change="del" />}
      <Code file={full} text={d.after.replace(/\n$/, "")} change="add" />
    </pre>)}
    {err && s.output && <pre class="step-err">{s.output}</pre>}
  </>;
  else if (plan) body = <PlanList items={plan} />;
  else if (file) body = <pre class="numbered"><span class="gutter" aria-hidden="true">{file.text.split("\n").map((_, i) => file.from + i).join("\n")}</span><span class="numbered-code"><Code file={full} text={file.text} /></span></pre>;
  else {
    const hits = kind === "search" && link && s.status === "ok" ? searchHits(s.output) : [];
    body = <>
      <Args input={s.input} skip={kind === "read" ? ["file_path", "filePath", "path"] : []} />
      {hits.length > 0 ? <ul class="hits">{hits.slice(0, 200).map((h, i) => (
        <li key={i}><a href={link!(h.path, h.line)}><span class="mono">{h.path}{h.line ? `:${h.line}` : ""}</span>{h.text && <span class="hit-text truncate">{h.text}</span>}</a></li>
      ))}{hits.length > 200 && <li class="faint xs">{hits.length - 200} more</li>}</ul> : out}
      {!s.output && !s.images?.length && s.status !== "running" && <p class="faint xs">No output.</p>}
    </>;
  }
  return <div class="step-body">{kind === "read" && full.length > 60 && <span class="step-path mono">{full}</span>}{body}</div>;
}

/** How long a call has been running, once that is worth knowing. */
function Running({ at }: { at?: number }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  const ms = at ? Date.now() - at : 0;
  return ms > 2000 ? <span class="step-note">{duration(ms)}</span> : null;
}

/** One thing the agent did, as a sentence ("Read src/auth.ts") with what came of it; opens to what went in and came out. Pictures show without opening it. */
export function StepRow({ s, root, link, devId }: { s: Step; root?: string; link?: FileLink; devId?: string }) {
  const [open, setOpen] = useState(false);
  const d = describe(s, root), o = outcome(s), time = took(s);
  const file = (d.kind === "read" || d.kind === "edit") && d.mono && link && !/^(\/|[A-Za-z]:)/.test(d.target) ? link(d.target) : undefined;
  return (
    <div class={"step step-" + s.status}>
      <button type="button" class="step-head" aria-expanded={open} title={d.full || undefined} onClick={() => setOpen(!open)}>
        <span class={"step-ico k-" + d.kind}><Icon name={s.status === "error" ? "x" : s.images?.length ? "image" : ICON[d.kind]} size={14} /></span>
        <span class="step-text truncate">{d.about ? <><span class="step-target">{d.about}</span> <span class="step-line mono">{d.target}</span></>
          : <><span class="step-verb">{d.verb}</span>{d.target && <> <span class={d.mono ? "step-target mono" : "step-target"}>{d.target}</span></>}</>}</span>
        {o ? <span class={"step-note" + (o.bad ? " bad" : "")}>{o.text}</span> : s.status === "error" && <span class="step-failed">failed</span>}
        {s.status === "running" ? <Running at={s.at} /> : time && <span class="step-note faint">{time}</span>}
        <Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
      </button>
      {file && <a class="step-open" href={file} title={`Open ${d.target}`} aria-label={`Open ${d.target}`}><Icon name="external" size={13} /></a>}
      {open && <StepBody s={s} kind={d.kind} full={d.full} about={d.about} link={link} />}
      {devId && <Images of={[s]} root={root} devId={devId} />}
    </div>
  );
}

const THUMBS = 6;
function Images({ of, root, devId }: { of: Step[]; root?: string; devId: string }) {
  const [all, setAll] = useState(false);
  const list = of.flatMap((s) => (s.images ?? []).map((im) => ({ im, name: describe(s, root).target.split("/").pop() || "Picture" })));
  if (!list.length) return null;
  return <div class="step-images">{(all ? list : list.slice(0, THUMBS)).map(({ im, name }) => <MediaThumb key={im.id} devId={devId} id={im.id} name={name} size={im.size} />)}
    {!all && list.length > THUMBS && <Button type="button" sm onClick={() => setAll(true)}>{list.length - THUMBS} more</Button>}</div>;
}

const TICKS = 32;
/**
 * A run of steps. One or two are simply listed. More fold into what they amount to ("Read 5 files, edited 2 files"), with a mark for each
 * call and the pictures they returned; while they are still happening, the latest one shows below that line, so you see it move without
 * the list pushing the conversation away.
 */
export function Steps({ steps, live, root, link, devId }: { steps: Step[]; live: boolean; root?: string; link?: FileLink; devId?: string }) {
  const [open, setOpen] = useState(false);
  const failed = steps.filter((s) => s.status === "error").length, last = steps[steps.length - 1]!, row = (s: Step) => <StepRow key={s.id} s={s} root={root} link={link} devId={devId} />;
  if (steps.length <= 2) return <div class="steps">{steps.map(row)}</div>;
  return (
    <div class="steps">
      <button type="button" class="steps-sum" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
        <span class="truncate">{summarize(steps, root)}</span>
        {failed > 0 && <span class="step-failed">{failed} failed</span>}
        <span class="ticks" aria-hidden="true">{steps.slice(-TICKS).map((s) => <i key={s.id} class={s.status === "ok" ? "t-" + kindOf(s.name) : "t-" + s.status} />)}</span>
      </button>
      {open ? <div class="steps-line">{steps.map(row)}</div> : <>
        {devId && <Images of={live ? steps.slice(0, -1) : steps} root={root} devId={devId} />}
        {live && <div class="steps-line">{row(last)}</div>}
      </>}
    </div>
  );
}
