import { useState } from "preact/hooks";
import { Icon, type IconName } from "../icons.tsx";
import { type Kind, type Step, bareCommand, describe, editDiff, summarize } from "./activity.ts";

const ICON: Record<Kind, IconName> = { read: "file", search: "search", edit: "pencil", run: "terminal", web: "external", plan: "list", agent: "agent", tool: "tool" };
const pretty = (input: string) => { try { return JSON.stringify(JSON.parse(input), null, 2); } catch { return input; } };
const lines = (s: string) => s.replace(/\n$/, "").split("\n");

/** What a step carried: an edit as before and after, a command as you would see it in a terminal, anything else as sent and answered. */
function StepBody({ s, kind, full }: { s: Step; kind: Kind; full: string }) {
  const diff = kind === "edit" ? editDiff(s.input) : null;
  if (diff) return (
    <div class="step-body">
      <pre class="step-diff">{diff.before && lines(diff.before).map((l, i) => <span class="del" key={"d" + i}>{l + "\n"}</span>)}{lines(diff.after).map((l, i) => <span class="add" key={"a" + i}>{l + "\n"}</span>)}</pre>
      {s.status === "error" && s.output && <pre class="step-err">{s.output}</pre>}
    </div>
  );
  return (
    <div class="step-body">
      {kind === "run" ? <pre><b class="step-prompt">$ </b>{full}{s.output && "\n\n" + s.output}</pre> : <>
        {s.input && s.input !== "{}" && <pre>{pretty(bareCommand(s.input))}</pre>}
        {s.output && <pre class={s.status === "error" ? "step-err" : ""}>{s.output}</pre>}
      </>}
      {!s.output && s.status !== "running" && <p class="faint xs">No output.</p>}
    </div>
  );
}

/** One thing the agent did, as a sentence ("Read src/auth.ts"); opens to what went in and came out. */
export function StepRow({ s, root }: { s: Step; root?: string }) {
  const [open, setOpen] = useState(false);
  const d = describe(s, root);
  return (
    <div class={"step step-" + s.status}>
      <button type="button" class="step-head" aria-expanded={open} title={d.full || undefined} onClick={() => setOpen(!open)}>
        <span class="step-ico"><Icon name={s.status === "error" ? "x" : ICON[d.kind]} size={14} /></span>
        <span class="step-text truncate"><span class="step-verb">{d.verb}</span>{d.target && <> <span class={d.mono ? "step-target mono" : "step-target"}>{d.target}</span></>}</span>
        {s.status === "error" && <span class="step-failed">failed</span>}
        <Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
      </button>
      {open && <StepBody s={s} kind={d.kind} full={d.full} />}
    </div>
  );
}

/**
 * A run of steps. One or two are simply listed. More fold into what they amount to ("Read 5 files, edited 2 files"); while they are still
 * happening, the latest one shows below that line, so you see it move without the list pushing the conversation away.
 */
export function Steps({ steps, live, root }: { steps: Step[]; live: boolean; root?: string }) {
  const [open, setOpen] = useState(false);
  const failed = steps.filter((s) => s.status === "error").length, last = steps[steps.length - 1]!;
  if (steps.length <= 2) return <div class="steps">{steps.map((s) => <StepRow key={s.id} s={s} root={root} />)}</div>;
  return (
    <div class="steps">
      <button type="button" class="steps-sum" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
        <span class="truncate">{summarize(steps, root)}</span>
        {failed > 0 && <span class="step-failed">{failed} failed</span>}
      </button>
      {open ? <div class="steps-line">{steps.map((s) => <StepRow key={s.id} s={s} root={root} />)}</div> : live && <div class="steps-line"><StepRow key={last.id} s={last} root={root} /></div>}
    </div>
  );
}
