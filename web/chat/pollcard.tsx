import { useState } from "preact/hooks";
import type { Block } from "../../shared/agentchat.ts";
import { YOU } from "../../shared/follow.ts";
import { POLL, tally } from "../../shared/poll.ts";
import { rpc, toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Badge, Button, Field, IconButton, Sheet } from "../ui.tsx";

type PollB = Extract<Block, { k: "poll" }>;
const failed = (e: unknown) => { const m = (e as Error).message; toast(/invalid request|unknown method/i.test(m) ? "Update this device's daemon to use polls" : m, true); };

/** A vote in a channel: tap an option to vote, tap it again to take that back. */
export function PollCard({ b, devId, threadId }: { b: PollB; devId: string; threadId: string }) {
  const [busy, setBusy] = useState(false), open = !b.closedAt, counts = tally(b), most = Math.max(...counts), mine = b.votes.find((v) => v.id === YOU)?.picks ?? [];
  const send = async (change: object) => {
    if (busy) return;
    setBusy(true);
    try { await rpc(devId, "channel.poll", { thread: threadId, id: b.id, ...change }); } catch (e) { failed(e); } finally { setBusy(false); }
  };
  const pick = (i: number) => void send({ picks: mine.includes(i) ? mine.filter((x) => x !== i) : b.multi ? [...mine, i] : [i] });
  return <div class={"ask acard poll" + (open ? " ask-open" : "")} role="group" aria-label={`Poll: ${b.question}`}>
    <div class="ask-head"><Icon name="list" size={14} /><span>Poll #{b.id}</span>{!open && <Badge>closed</Badge>}</div>
    <p class="acard-title">{b.question}</p>
    <div class="poll-options">{b.options.map((o, i) => {
      const on = mine.includes(i), who = b.votes.filter((v) => v.picks.includes(i)).map((v) => v.name);
      return <button type="button" key={i} class={"poll-option" + (on ? " on" : "") + (!open && most > 0 && counts[i] === most ? " won" : "")} aria-pressed={on} disabled={!open || busy} onClick={() => pick(i)}
        style={{ "--n": `${b.votes.length ? Math.round(counts[i]! / b.votes.length * 100) : 0}%` }}>
        <span class="poll-line"><span class="poll-text">{o}</span>{on && <Icon name="check" size={14} />}<b>{counts[i]}</b></span>
        {who.length > 0 && <span class="poll-who">{who.join(", ")}</span>}
      </button>;
    })}</div>
    <div class="acard-actions"><span class="acard-later faint xs">{b.votes.length} voted{open && b.multi ? " · pick any number" : ""}</span>
      {open && <Button sm ghost disabled={busy} onClick={() => void send({ close: true })}>Close poll</Button>}</div>
  </div>;
}

export function PollSheet({ devId, threadId, start, onClose, onDone }: { devId: string; threadId: string; /** The question typed after /poll. */ start: string; onClose: () => void; onDone: () => void }) {
  const [question, setQuestion] = useState(start.replace(/\s+/g, " ").slice(0, POLL.question)), [options, setOptions] = useState(["", ""]), [multi, setMulti] = useState(false), [busy, setBusy] = useState(false);
  const filled = options.map((o) => o.trim()).filter(Boolean), twice = new Set(filled.map((o) => o.toLowerCase())).size < filled.length, ready = !!question.trim() && filled.length >= 2 && !twice;
  const create = async () => {
    if (busy || !ready) return;
    setBusy(true);
    try { await rpc(devId, "channel.poll", { thread: threadId, question: question.trim(), options: filled, ...(multi ? { multi: true } : {}) }); onDone(); onClose(); } catch (e) { failed(e); setBusy(false); }
  };
  return <Sheet title="New poll" onClose={onClose} scrollable>
    <form class="stack" onSubmit={(e) => { e.preventDefault(); void create(); }}>
      <Field label="Question" id="poll-q"><input id="poll-q" value={question} maxLength={POLL.question} autocomplete="off" onInput={(e) => setQuestion(e.currentTarget.value)} /></Field>
      <div class="field"><label for="poll-o0">Options</label><div class="poll-inputs">{options.map((o, i) => <div class="poll-input" key={i}>
        <input id={`poll-o${i}`} value={o} maxLength={POLL.option} placeholder={`Option ${i + 1}`} aria-label={`Option ${i + 1}`} autocomplete="off" onInput={(e) => { const v = e.currentTarget.value; setOptions((l) => l.map((x, n) => n === i ? v : x)); }} />
        {options.length > 2 && <IconButton icon="x" label={`Remove option ${i + 1}`} onClick={() => setOptions((l) => l.filter((_, n) => n !== i))} />}
      </div>)}</div>{twice && <div class="hint">Two options are the same.</div>}</div>
      {options.length < POLL.options && <div><Button sm ghost icon="plus" onClick={() => setOptions((l) => [...l, ""])}>Add option</Button></div>}
      <label class="acard-check"><input type="checkbox" checked={multi} onChange={(e) => setMulti(e.currentTarget.checked)} /><span>Allow several picks</span></label>
      <Button type="submit" primary disabled={busy || !ready}>{busy ? "One moment…" : "Start poll"}</Button>
    </form>
  </Sheet>;
}
