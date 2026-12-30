import { useMemo, useState } from "preact/hooks";
import type { Block } from "../../shared/agentchat.ts";
import { ASK_LIMITS, parseFormAnswer, planSections, type FormField, type FormValue, type PlanAnswer, type PlanComment, type ReviewAnswer } from "../../shared/asks.ts";
import type { PatchReviewComment } from "../../shared/continuous.ts";
import { rpc, toast } from "../api.ts";
import { Icon, type IconName } from "../icons.tsx";
import { lazy } from "../lazy.tsx";
import { splitDiff } from "../patchmodel.ts";
import { Badge, Button } from "../ui.tsx";
import { Markdown } from "./Markdown.tsx";

const PatchDiff = lazy(() => import("../patchchanges.tsx").then((m) => m.PatchDiff));

/**
 * The structured cards an agent can show through the bridge (shared/asks.ts): a form, a plan to sign off (comments on any part), a review of
 * its changes (comments on lines of a syntax-coloured diff), and a secret (written to an env file on the device, never into the conversation).
 * A form, plan or review stays answerable after the reply ends ("open"): the answer then starts the agent's next message.
 */
type Ask = Extract<Block, { k: "ask" }>;
type P = { b: Ask; devId: string; threadId: string };

const answerable = (b: Ask) => b.state === "waiting" || b.state === "open";
const parse = <T,>(s?: string): T | null => { try { return s ? JSON.parse(s) as T : null; } catch { return null; } };

function Head({ icon, label, b, done }: { icon: IconName; label: string; b: Ask; done?: string }) {
  return (
    <div class="ask-head">
      <Icon name={icon} size={14} /><span>{label}</span>
      {b.state === "open" && <Badge tone="warn">waiting for you</Badge>}
      {b.state === "expired" && <Badge tone="warn">no answer in time</Badge>}
      {b.state === "cancelled" && <Badge>closed</Badge>}
      {done && <Badge tone={done === "Approved" || done === "Saved" || done === "Sent" ? "ok" : "warn"}>{done}</Badge>}
    </div>
  );
}
export const LaterNote = ({ b }: { b: Ask }) => b.state === "open" ? <p class="faint xs acard-later">The agent's reply has ended; your answer starts its next message.</p> : null;

function useSend(p: P) {
  const [busy, setBusy] = useState("");
  const send = async (what: string, value: unknown) => {
    if (busy) return false;
    setBusy(what);
    try { await rpc(p.devId, "chat.answer", { thread: p.threadId, ask: p.b.id, answer: JSON.stringify(value) }); return true; }
    catch (e) { toast((e as Error).message, true); return false; }
    finally { setBusy(""); }
  };
  return { busy, send };
}

// ---------------------------------------------------------------- form

function FieldInput({ f, v, set, disabled }: { f: FormField; v: FormValue | undefined; set: (v: FormValue | undefined) => void; disabled: boolean }) {
  const id = `ff-${f.name}`;
  switch (f.type) {
    case "textarea": return <textarea id={id} class="input" rows={3} maxLength={ASK_LIMITS.fieldValue} placeholder={f.placeholder} disabled={disabled} value={(v as string) ?? ""} onInput={(e) => set(e.currentTarget.value)} />;
    case "number": return <input id={id} class="input" type="number" inputMode="decimal" placeholder={f.placeholder} disabled={disabled} value={v === undefined ? "" : String(v)} onInput={(e) => set(e.currentTarget.value === "" ? undefined : Number(e.currentTarget.value))} />;
    case "checkbox": return <label class="acard-check"><input id={id} type="checkbox" disabled={disabled} checked={v === true} onChange={(e) => set(e.currentTarget.checked)} /><span>{f.label}</span></label>;
    case "choice": return (
      <div class="acard-choices" role="radiogroup" aria-labelledby={id + "-l"}>
        {f.options!.map((o) => <button type="button" key={o} role="radio" aria-checked={v === o} class={"chip-opt" + (v === o ? " on" : "")} disabled={disabled} onClick={() => set(v === o ? undefined : o)}>{o}</button>)}
      </div>
    );
    case "multi": {
      const list = (v as string[] | undefined) ?? [];
      return (
        <div class="acard-choices" role="group" aria-labelledby={id + "-l"}>
          {f.options!.map((o) => { const on = list.includes(o); return <button type="button" key={o} aria-pressed={on} class={"chip-opt" + (on ? " on" : "")} disabled={disabled} onClick={() => set(on ? list.filter((x) => x !== o) : [...list, o])}>{on && <Icon name="check" size={12} />}{o}</button>; })}
        </div>
      );
    }
    default: return <input id={id} class="input" maxLength={ASK_LIMITS.fieldValue} placeholder={f.placeholder} disabled={disabled} value={(v as string) ?? ""} onInput={(e) => set(e.currentTarget.value)} />;
  }
}

export function FormCard(p: P) {
  const { b } = p;
  const fields = b.fields ?? [];
  const [vals, setVals] = useState<Record<string, FormValue | undefined>>(() => Object.fromEntries(fields.map((f) => [f.name, f.default])));
  const [err, setErr] = useState("");
  const { busy, send } = useSend(p);
  const open = answerable(b);
  const done = b.state === "answered" ? parse<Record<string, FormValue | null>>(b.answer) : null;
  const submit = async () => {
    const clean = Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]));
    try { parseFormAnswer(fields, JSON.stringify(clean)); } catch (e) { setErr((e as Error).message); return; }
    setErr("");
    await send("submit", clean);
  };
  return (
    <div class={"ask acard" + (open ? " ask-open" : "")} role="group" aria-label={`Form: ${b.title}`}>
      <Head icon="list" label={open ? "The agent needs some details" : "Form"} b={b} done={done ? "Sent" : undefined} />
      <h4 class="acard-title">{b.title}</h4>
      {b.question && b.question !== b.title && <p class="ask-q">{b.question}</p>}
      {done ? (
        <dl class="acard-answers">{fields.map((f) => { const v = done[f.name]; return <div key={f.name}><dt>{f.label}</dt><dd>{v === null || v === undefined ? <span class="faint">—</span> : Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "Yes" : "No") : String(v)}</dd></div>; })}</dl>
      ) : (
        <form class="acard-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          {fields.map((f) => (
            <div class="field" key={f.name}>
              {f.type !== "checkbox" && <label id={`ff-${f.name}-l`} for={`ff-${f.name}`}>{f.label}{f.required && <span class="req" aria-label="required"> *</span>}</label>}
              <FieldInput f={f} v={vals[f.name]} disabled={!open || !!busy} set={(v) => setVals((x) => ({ ...x, [f.name]: v }))} />
              {f.help && <div class="hint">{f.help}</div>}
            </div>
          ))}
          {err && <p class="acard-err" role="alert">{err}</p>}
          {open && <div class="acard-actions"><LaterNote b={b} /><Button sm primary type="submit" disabled={!!busy}>{busy ? "Sending…" : "Send"}</Button></div>}
        </form>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- comments and the decision (plan and review)

function Decide({ busy, count, note, setNote, onSend }: { busy: string; count: number; note: string; setNote: (s: string) => void; onSend: (d: "approve" | "changes") => void }) {
  return (
    <div class="acard-decide">
      <textarea class="input" rows={2} maxLength={ASK_LIMITS.note} value={note} placeholder={count ? `Overall note (optional) · ${count} comment${count === 1 ? "" : "s"} so far` : "Overall note (optional)"} aria-label="Overall note" onInput={(e) => setNote(e.currentTarget.value)} />
      <div class="acard-actions">
        <Button sm disabled={!!busy || (!note.trim() && !count)} title={!note.trim() && !count ? "Add a note or a comment first" : undefined} onClick={() => onSend("changes")}>{busy === "changes" ? "Sending…" : "Request changes"}</Button>
        <Button sm primary icon="check" disabled={!!busy} onClick={() => onSend("approve")}>{busy === "approve" ? "Sending…" : count ? "Approve with comments" : "Approve"}</Button>
      </div>
    </div>
  );
}

function Outcome({ a }: { a: PlanAnswer | ReviewAnswer }) {
  return a.note ? <div class="acard-note"><b>Your note</b><p>{a.note}</p></div> : null;
}

function CommentBox({ onSave, onCancel, label }: { onSave: (t: string) => void; onCancel: () => void; label: string }) {
  const [text, setText] = useState("");
  return (
    <div class="acard-cbox">
      <textarea class="input" rows={2} autofocus maxLength={ASK_LIMITS.comment} value={text} aria-label={label} placeholder="Your comment…" onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && text.trim()) onSave(text.trim()); if (e.key === "Escape") onCancel(); }} />
      <div class="acard-actions"><Button sm ghost onClick={onCancel}>Cancel</Button><Button sm primary disabled={!text.trim()} onClick={() => onSave(text.trim())}>Add comment</Button></div>
    </div>
  );
}

// ---------------------------------------------------------------- plan

export function PlanSignoff(p: P) {
  const { b } = p;
  const sections = useMemo(() => planSections(b.markdown ?? ""), [b.markdown]);
  const done = b.state === "answered" ? parse<PlanAnswer>(b.answer) : null;
  const [drafts, setDrafts] = useState<PlanComment[]>([]);
  const [at, setAt] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const { busy, send } = useSend(p);
  const open = answerable(b);
  const comments = done?.comments ?? drafts;
  const quote = (i: number) => sections[i]!.replace(/[#>*_`|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, ASK_LIMITS.quote - 1);
  const decide = async (decision: "approve" | "changes") => {
    if (await send(decision, { decision, ...(note.trim() ? { note: note.trim() } : {}), comments: drafts })) setDrafts([]);
  };
  return (
    <div class={"ask acard acard-plan" + (open ? " ask-open" : "")} role="group" aria-label={`Plan: ${b.title}`}>
      <Head icon="outline" label={open ? "Plan for your sign-off" : "Plan"} b={b} done={done ? (done.decision === "approve" ? "Approved" : "Changes requested") : undefined} />
      <h4 class="acard-title">{b.title}</h4>
      <div class="acard-doc">
        {sections.map((s, i) => {
          const mine = comments.filter((c) => c.block === i);
          return (
            <div class={"acard-sec" + (at === i ? " is-active" : "") + (mine.length ? " has-c" : "")} key={i}>
              <div class="acard-sec-body"><Markdown text={s} /></div>
              {open && at !== i && <button type="button" class="acard-cbtn" aria-label={`Comment on: ${quote(i)}`} title="Comment on this" onClick={() => setAt(i)}><Icon name="message" size={13} /></button>}
              {mine.map((c, k) => (
                <div class="acard-comment" key={k}><Icon name="message" size={12} /><p>{c.text}</p>
                  {!done && open && <button type="button" class="acard-x" aria-label="Remove comment" onClick={() => setDrafts(drafts.filter((d) => d !== c))}><Icon name="x" size={12} /></button>}</div>
              ))}
              {at === i && <CommentBox label={`Comment on: ${quote(i)}`} onCancel={() => setAt(null)} onSave={(t) => { setDrafts([...drafts, { block: i, quote: quote(i), text: t }]); setAt(null); }} />}
            </div>
          );
        })}
      </div>
      {done ? <Outcome a={done} /> : open && <><LaterNote b={b} /><Decide busy={busy} count={drafts.length} note={note} setNote={setNote} onSend={(d) => void decide(d)} /></>}
    </div>
  );
}

// ---------------------------------------------------------------- review

export function ReviewCard(p: P) {
  const { b } = p;
  const files = useMemo(() => splitDiff(b.diff ?? "", b.files ?? []), [b.diff, b.files]);
  const done = b.state === "answered" ? parse<ReviewAnswer>(b.answer) : null;
  const [drafts, setDrafts] = useState<PatchReviewComment[]>([]);
  const [shut, setShut] = useState<Record<string, boolean>>(() => Object.fromEntries(files.map((f, i) => [f.path, i >= 4])));
  const [split, setSplit] = useState(false);
  const [note, setNote] = useState("");
  const { busy, send } = useSend(p);
  const open = answerable(b);
  const shown: PatchReviewComment[] = done ? done.comments.map((c, i) => ({ id: "a" + i, ...c, createdAt: 0 })) : drafts;
  const adds = files.reduce((n, f) => n + f.added, 0), dels = files.reduce((n, f) => n + f.removed, 0);
  const add = async (file: string, line: number, side: "before" | "after", text: string) => {
    if (drafts.length >= ASK_LIMITS.comments) { toast(`At most ${ASK_LIMITS.comments} comments`, true); throw new Error("too many"); }
    setDrafts((d) => [...d, { id: Math.random().toString(36).slice(2), file, line, side, text: text.slice(0, ASK_LIMITS.comment), createdAt: Date.now() }]);
  };
  const decide = async (decision: "approve" | "changes") => {
    if (await send(decision, { decision, ...(note.trim() ? { note: note.trim() } : {}), comments: drafts.map(({ file, line, side, text }) => ({ file, line, side, text })) })) setDrafts([]);
  };
  return (
    <div class={"ask acard acard-review" + (open ? " ask-open" : "")} role="group" aria-label={`Review: ${b.title}`}>
      <Head icon="changes" label={open ? "Review requested" : "Review"} b={b} done={done ? (done.decision === "approve" ? "Approved" : "Changes requested") : undefined} />
      <h4 class="acard-title">{b.title}</h4>
      {b.markdown && <div class="acard-intro"><Markdown text={b.markdown} /></div>}
      <div class="acard-sum">
        <span>{files.length} file{files.length === 1 ? "" : "s"} <b class="add-c">+{adds}</b> <b class="del-c">-{dels}</b></span>
        {open && <span class="faint xs">Tap a line number to comment</span>}
        <span class="cluster">
          <Button sm ghost onClick={() => setShut(Object.fromEntries(files.map((f) => [f.path, !Object.values(shut).every(Boolean)])))}>{Object.values(shut).every(Boolean) ? "Expand all" : "Collapse all"}</Button>
          <Button sm ghost class="desk-only" aria-pressed={split} onClick={() => setSplit(!split)}>{split ? "Unified" : "Split"}</Button>
        </span>
      </div>
      {b.truncated && <p class="faint xs">The diff was too long and was cut; the agent was told.</p>}
      {files.map((f) => {
        const mine = shown.filter((c) => c.file === f.path);
        return (
          <section class="acard-file" key={f.path}>
            <button type="button" class="acard-fhead" aria-expanded={!shut[f.path]} onClick={() => setShut({ ...shut, [f.path]: !shut[f.path] })}>
              <Icon name={shut[f.path] ? "chevron-right" : "chevron-down"} size={14} />
              <span class="mono truncate">{f.path}</span>
              {mine.length > 0 && <span class="pr-ncom"><Icon name="message" size={12} />{mine.length}</span>}
              <span class="acard-fcount"><b class="add-c">+{f.added}</b> <b class="del-c">-{f.removed}</b></span>
            </button>
            {!shut[f.path] && <PatchDiff file={f} comments={mine} canComment={open && !busy} onAdd={add} layout={split ? "split" : "unified"} wrap={false} canEdit={false} droppedHunks={[]} onHunkDecision={() => {}} />}
            {!done && mine.length > 0 && open && <div class="acard-drafts">{mine.map((c) => (
              <span key={c.id} class="acard-draft"><span class="mono xs">{c.side === "before" ? "old" : "new"} L{c.line}</span><span class="truncate">{c.text}</span>
                <button type="button" class="acard-x" aria-label="Remove comment" onClick={() => setDrafts(drafts.filter((d) => d.id !== c.id))}><Icon name="x" size={12} /></button></span>
            ))}</div>}
          </section>
        );
      })}
      {done ? <Outcome a={done} /> : open && <><LaterNote b={b} /><Decide busy={busy} count={drafts.length} note={note} setNote={setNote} onSend={(d) => void decide(d)} /></>}
    </div>
  );
}

// ---------------------------------------------------------------- secret

export function SecretCard(p: P) {
  const { b, devId, threadId } = p;
  const s = b.secret ?? { name: b.title ?? "", file: ".env" };
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const open = b.state === "waiting";
  const save = async () => {
    if (!value || busy) return;
    setBusy(true);
    try { await rpc(devId, "chat.secret", { thread: threadId, ask: b.id, value }); setValue(""); }
    catch (e) { toast((e as Error).message, true); }
    finally { setBusy(false); }
  };
  return (
    <div class={"ask acard acard-secret" + (open ? " ask-open" : "")} role="group" aria-label={`Secret requested: ${s.name}`}>
      <Head icon="shield" label={open ? "The agent needs a secret" : "Secret"} b={b} done={b.state === "answered" ? "Saved" : undefined} />
      <p class="ask-q">{b.question}</p>
      <p class="acard-where"><code>{s.name}</code> → <code>{s.file}</code> in this workspace</p>
      {open ? (
        <form class="ask-text" autocomplete="off" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <input class="input mono" type={(show ? "text" : "password") as "text"} name={`doroko-secret-${b.id}`} autocomplete="new-password" spellcheck={false} autocapitalize="off" autocorrect="off"
            maxLength={ASK_LIMITS.secretValue} value={value} placeholder={`Value for ${s.name}`} aria-label={`Value for ${s.name}`} onInput={(e) => setValue(e.currentTarget.value)} />
          <button type="button" class="btn btn-sm btn-ghost" aria-pressed={show} onClick={() => setShow(!show)}>{show ? "Hide" : "Show"}</button>
          <button type="submit" class="btn btn-sm btn-primary" disabled={!value || busy}>{busy ? "Saving…" : "Save"}</button>
        </form>
      ) : b.state === "answered" && s.ignored === false ? (
        <p class="acard-err" role="alert"><Icon name="alert" size={13} /> {s.file} is not ignored by git: add it to .gitignore before committing.</p>
      ) : null}
      {open && <p class="faint xs">Written straight to that file on the device, end-to-end encrypted. It never enters the conversation, the agent's context or the server.</p>}
    </div>
  );
}
