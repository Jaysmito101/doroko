import { useState } from "preact/hooks";
import type { MentorState } from "../../shared/agentchat.ts";
import { Icon } from "../icons.tsx";
import { useFlag } from "../prefs.ts";
import { Button, Card, Section, Sheet } from "../ui.tsx";

export const useMentorDefault = () => useFlag("mentor", false);

export function MentorSettings() {
  const [enabled, setEnabled] = useMentorDefault();
  return <Section title="Conversations">
    <Card><div class="row">
      <div>
        <div class="card-title">Mentor Mode</div>
        <div class="faint small">Start new chats in this browser with a tutor. You explain your reasoning and do the work. Your mentor challenges assumptions and reviews your attempt. Once enabled for a thread, it stays on.</div>
      </div>
      <Button sm aria-label="Mentor Mode for new chats" aria-pressed={enabled} class={enabled ? "btn-on" : ""} onClick={() => setEnabled(!enabled)}>{enabled ? "On" : "Off"}</Button>
    </div></Card>
  </Section>;
}

const stages = { start: "Choose a topic", explain: "Explain it", practice: "Try it", complete: "Demonstrated" };

export function MentorProgress({ state }: { state?: MentorState }) {
  const [open, setOpen] = useState(false);
  const phase = state?.phase ?? "start";
  return <>
    <button type="button" class="mentor-progress" onClick={() => setOpen(true)} aria-label="Mentor Mode progress">
      <Icon name="mentor" size={17} />
      <strong>Mentor Mode</strong>
      <span class="truncate">{stages[phase]}{state?.topic && " · " + state.topic}</span>
      <Icon name="chevron-right" size={14} />
    </button>
    {open && <Sheet title="Mentor Mode" scrollable onClose={() => setOpen(false)}>
      <div class="mentor-record">
        <div class="mentor-steps">{(["explain", "practice", "complete"] as const).map(step =>
          <span key={step} aria-current={step === phase ? "step" : undefined}>{stages[step]}</span>)}</div>
        <h3>{state?.topic || "What do you want to learn?"}</h3>
        {state?.feedback && <p>{state.feedback}</p>}
        {state?.question && <Card><strong>Your turn</strong><p>{state.question}</p></Card>}
        {!!state?.attempts && <p class="small faint">Attempts on this topic · {state.attempts}</p>}
        {!!state?.learned.length && <>
          <h3>Recently demonstrated</h3>
          {[...state.learned].reverse().map((item, i) => <div key={i}><b>{item.topic}</b><p class="small faint">{item.feedback}</p></div>)}
        </>}
        <p class="faint small">Mentor Mode is locked for this thread. Reply in your own words after your mentor finishes. Explain the idea, then show your independent attempt to complete a topic.</p>
      </div>
    </Sheet>}
  </>;
}
