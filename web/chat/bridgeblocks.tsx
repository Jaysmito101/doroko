import { useState } from "preact/hooks";
import type { Block } from "../../shared/agentchat.ts";
import { rpc, toast } from "../api.ts";
import { Icon, type IconName } from "../icons.tsx";
import { Badge } from "../ui.tsx";

type Ask = Extract<Block, { k: "ask" }>;
type NoticeB = Extract<Block, { k: "notice" }>;
type Progress = Extract<Block, { k: "progress" }>;
type Scheduled = Extract<Block, { k: "scheduled" }>;

const when = (at: number) => {
  const d = new Date(at), today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};
export const everyText = (min: number) => (min % 1440 === 0 ? `every ${min / 1440 === 1 ? "day" : `${min / 1440} days`}` : min % 60 === 0 ? `every ${min / 60 === 1 ? "hour" : `${min / 60} hours`}` : `every ${min} min`);

/** A question the agent is waiting on: buttons for its options, a text box when it accepts free text. Answered once. */
export function AskCard({ b, devId, threadId }: { b: Ask; devId: string; threadId: string }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState("");
  const [sent, setSent] = useState("");
  const send = async (answer: string) => {
    const a = answer.trim();
    if (!a || busy) return;
    setBusy(a);
    try { await rpc(devId, "chat.answer", { thread: threadId, ask: b.id, answer: a }); setSent(a); }
    catch (e) { toast((e as Error).message, true); }
    setBusy("");
  };
  const waiting = b.state === "waiting" && !sent;
  return (
    <div class={"ask" + (waiting ? " ask-open" : "")} role="group" aria-label="Question from the agent">
      <div class="ask-head"><Icon name="message" size={14} /><span>{waiting ? "The agent is asking" : "The agent asked"}</span>
        {b.state === "expired" && <Badge tone="warn">no answer in time</Badge>}{b.state === "cancelled" && <Badge>closed</Badge>}</div>
      <p class="ask-q">{b.question}</p>
      {waiting ? <>
        {b.options.length > 0 && <div class="ask-opts">{b.options.map((o, i) => (
          <button type="button" key={o} class={"btn btn-sm" + (i === 0 ? " btn-primary" : "")} disabled={!!busy} onClick={() => void send(o)}>{busy === o ? "Sending…" : o}</button>
        ))}</div>}
        {b.allowText && <form class="ask-text" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
          <input class="input" value={text} maxLength={4000} placeholder={b.options.length ? "Or type an answer…" : "Type your answer…"} aria-label="Your answer" onInput={(e) => setText(e.currentTarget.value)} />
          <button type="submit" class="btn btn-sm btn-primary" disabled={!text.trim() || !!busy} aria-label="Send answer"><Icon name="send" size={14} /></button>
        </form>}
      </> : (b.answer || sent) ? <div class="ask-answer"><Icon name="check" size={14} /><span>{b.answer ?? sent}</span></div> : null}
    </div>
  );
}

const LEVEL: Record<NoticeB["level"], { icon: IconName; tone: string }> = {
  info: { icon: "info", tone: "" }, success: { icon: "check", tone: "ok" }, warn: { icon: "alert", tone: "warn" }, error: { icon: "alert", tone: "danger" },
};
export function NoticeCard({ b }: { b: NoticeB }) {
  const l = LEVEL[b.level];
  return (
    <div class={"bnotice" + (l.tone ? " bnotice-" + l.tone : "")} role="status">
      <Icon name={l.icon} size={15} />
      <div><b>{b.title}</b>{b.body && <p>{b.body}</p>}</div>
    </div>
  );
}

export function ProgressBar({ b }: { b: Progress }) {
  const pct = b.max && b.value !== undefined ? Math.max(0, Math.min(100, (b.value / b.max) * 100)) : null;
  return (
    <div class="bprogress" role="progressbar" aria-label={b.label} {...(pct !== null ? { "aria-valuenow": Math.round(pct), "aria-valuemin": 0, "aria-valuemax": 100 } : {})}>
      <div class="bprogress-row"><span class="truncate">{b.label}</span>{pct !== null && <span class="faint xs">{b.value}/{b.max}</span>}</div>
      <div class="bprogress-track"><i class={pct === null ? "indet" : ""} style={pct !== null ? { width: pct + "%" } : undefined} /></div>
    </div>
  );
}

export function ScheduledCard({ b, toolsHref }: { b: Scheduled; toolsHref: string }) {
  return (
    <a class="bsched" href={toolsHref}>
      <Icon name="history" size={14} />
      <span class="truncate">Scheduled <b>{b.title}</b> · {when(b.at)}{b.every ? ` · ${everyText(b.every)}` : ""}</span>
    </a>
  );
}
