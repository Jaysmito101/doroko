import { useEffect, useRef, useState } from "preact/hooks";
import type { Block } from "../../shared/agentchat.ts";
import { fmtSize, rpc, toast } from "../api.ts";
import { Icon, type IconName } from "../icons.tsx";
import { everyText } from "../calendar/model.ts";
import { loadChatMedia, type ChatMedia } from "../rawimage.ts";
import { href } from "../router.ts";
import { Badge } from "../ui.tsx";
import { LaterNote } from "./askcards.tsx";
import { Lightbox } from "./image.tsx";
import { TextSheet, readAs } from "./textview.tsx";

type Ask = Extract<Block, { k: "ask" }>;
type NoticeB = Extract<Block, { k: "notice" }>;
type Progress = Extract<Block, { k: "progress" }>;
type Scheduled = Extract<Block, { k: "scheduled" }>;
type MediaB = Extract<Block, { k: "media" }>;

const when = (at: number) => {
  const d = new Date(at), today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

/**
 * Replies whose remote commands, or actions on other conversations (each kind on its own), this browser allows without asking each time. Kept only in this tab, for the reply that is running: the
 * daemon still asks for every command, and this tab answers it. Nothing is stored, so a reload or another browser asks again.
 */
const allowAll = new Set<string>();
const allowKey = (devId: string, threadId: string, reply: string, scope: string) => `${devId}:${threadId}:${reply}:${scope}`;

/** A question the agent is waiting on: buttons for its options, a text box when it accepts free text. Answered once. */
export function AskCard({ b, devId, threadId, reply, live }: { b: Ask; devId: string; threadId: string; reply?: string; live?: boolean }) {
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
  const waiting = (b.state === "waiting" || b.state === "open") && !sent;
  const key = reply && b.scope ? allowKey(devId, threadId, reply, b.scope) : "";
  const canAllowAll = waiting && !!key && !!live && b.options.includes("Allow");
  useEffect(() => { if (canAllowAll && allowAll.has(key)) void send("Allow"); }, [canAllowAll, key]);
  useEffect(() => { if (key && live === false) allowAll.delete(key); }, [key, live]); // the reply ended: the next one asks again
  return (
    <div class={"ask" + (waiting ? " ask-open" : "")} role="group" aria-label="Question from the agent">
      <div class="ask-head"><Icon name="message" size={14} /><span>{waiting ? "The agent is asking" : "The agent asked"}</span>
        {b.state === "open" && waiting && <Badge tone="warn">waiting for you</Badge>}{b.state === "expired" && <Badge tone="warn">no answer in time</Badge>}{b.state === "cancelled" && <Badge>closed</Badge>}</div>
      <p class="ask-q">{b.question}</p>
      {waiting ? <>
        {b.options.length > 0 && <div class="ask-opts">{b.options.map((o, i) => (
          <button type="button" key={o} class={"btn btn-sm" + (i === 0 ? " btn-primary" : "")} disabled={!!busy} onClick={() => void send(o)}>{busy === o ? "Sending…" : o}</button>
        ))}{canAllowAll && <button type="button" class="btn btn-sm" disabled={!!busy} title={b.scope === "shell" ? "Allow every command this agent runs on your other devices until this reply ends. Only this browser tab remembers it." : "Allow everything this agent does with your other conversations (messages, new ones, stops) until this reply ends. Only this browser tab remembers it."}
          onClick={() => { allowAll.add(key); void send("Allow"); }}>Allow all this reply</button>}</div>}
        {b.allowText && <form class="ask-text" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
          <input class="input" value={text} maxLength={4000} placeholder={b.options.length ? "Or type an answer…" : "Type your answer…"} aria-label="Your answer" onInput={(e) => setText(e.currentTarget.value)} />
          <button type="submit" class="btn btn-sm btn-primary" disabled={!text.trim() || !!busy} aria-label="Send answer"><Icon name="send" size={14} /></button>
        </form>}
        {b.state === "open" && <LaterNote b={b} />}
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
      <div class="bprogress-row"><span class="truncate">{b.label}</span>{pct !== null && <span class="faint xs">{b.max === 100 ? `${b.value}%` : `${b.value}/${b.max}`}</span>}</div>
      <div class="bprogress-track"><i class={pct === null ? "indet" : ""} style={pct !== null ? { width: pct + "%" } : undefined} /></div>
    </div>
  );
}

export function ScheduledCard({ b }: { b: Scheduled }) {
  return (
    <a class="bsched" href={href(["calendar"])}>
      <Icon name="calendar" size={14} />
      <span class="truncate">Scheduled <b>{b.title}</b> · {when(b.at)}{b.every ? ` · ${everyText(b.every)}` : ""}</span>
    </a>
  );
}

/** A picture a tool returned, small; it loads when it comes near the screen and opens full size. */
export function MediaThumb({ devId, id, name, size }: { devId: string; id: string; name: string; size: number }) {
  const [media, setMedia] = useState<ChatMedia | null>(null), [err, setErr] = useState(""), [big, setBig] = useState(false), [near, setNear] = useState(false);
  const box = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!box.current) return;
    const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) { setNear(true); io.disconnect(); } }, { rootMargin: "400px" });
    io.observe(box.current);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!near) return;
    let alive = true, revoke: (() => void) | undefined;
    loadChatMedia(devId, id).then((r) => { if (!alive) { r.revoke(); return; } revoke = r.revoke; setMedia(r); }, (e) => { if (alive) setErr((e as Error).message); });
    return () => { alive = false; revoke?.(); };
  }, [near, devId, id]);
  const why = err || (media && !media.url ? "too large to preview" : "");
  return <>
    <button ref={box} type="button" class="thumb" disabled={!media?.url} title={`${name} · ${fmtSize(size)}${why ? ` · ${why}` : ""}`} aria-label={`Enlarge ${name}`} onClick={() => setBig(true)}>
      {media?.url ? <img src={media.url} alt={name} /> : <span class="faint xs"><Icon name={why ? "alert" : "image"} size={14} /> {why || "Loading…"}</span>}
    </button>
    {big && media?.url && <Lightbox src={media.url} alt={name} onClose={() => setBig(false)} />}
  </>;
}

/** An image or video captured or sent directly to Doroko by the agent. */
export function MediaCard({ b, devId }: { b: MediaB; devId: string }) {
  const [media, setMedia] = useState<ChatMedia | null>(null);
  const [err, setErr] = useState("");
  const [big, setBig] = useState(false);

  useEffect(() => {
    let alive = true;
    let revoke: (() => void) | undefined;
    setMedia(null);
    setErr("");
    loadChatMedia(devId, b.id).then((res) => {
      if (!alive) { res.revoke(); return; }
      revoke = res.revoke;
      setMedia(res);
    }).catch((e) => { if (alive) setErr((e as Error).message); });
    return () => { alive = false; revoke?.(); };
  }, [devId, b.id]);

  const readable = b.kind === "document" && !!readAs(b.name) && !!media?.bytes;
  const what = <>
    <Icon name={b.kind === "document" ? "file" : b.kind} size={14} />
    <span class="truncate">{b.name}</span>
    <span class="faint xs">· {fmtSize(b.size)}</span>
  </>;
  return (
    <figure class="bmedia">
      <div class="bmedia-head">
        {readable ? <button type="button" class="bmedia-meta bmedia-open truncate" title={`Read ${b.name}`} onClick={() => setBig(true)}>{what}</button> : <span class="bmedia-meta truncate">{what}</span>}
        {readable && <button type="button" class="btn btn-sm bmedia-dl" onClick={() => setBig(true)}>Open</button>}
        {media && !media.tooLarge && media.url && (
          <a class="btn btn-sm bmedia-dl" href={media.url} download={b.name} aria-label={`Download ${b.name}`}>
            <Icon name="download" size={13} />{b.kind === "document" && !readable && " Download"}
          </a>
        )}
      </div>
      {err ? (
        <div class="bmedia-state"><Icon name="alert" size={14} /><span>Could not load {b.name}: {err}</span></div>
      ) : !media ? (
        <div class="bmedia-state">Loading {b.kind} ({fmtSize(b.size)})…</div>
      ) : media.tooLarge || !media.url ? (
        <div class="bmedia-state"><Icon name="alert" size={14} /><span>Too large to preview ({fmtSize(b.size)})</span></div>
      ) : media.kind === "document" ? null : media.kind === "video" ? (
        <div class="bmedia-body">
          <video controls playsInline preload="metadata" src={media.url} />
        </div>
      ) : (
        <div class="bmedia-body">
          <button type="button" class="bmedia-imgbtn" onClick={() => setBig(true)} aria-label={`Enlarge ${b.caption || b.name}`}>
            <img src={media.url} alt={b.caption || b.name} />
          </button>
          {big && <Lightbox src={media.url} alt={b.caption || b.name} onClose={() => setBig(false)} />}
        </div>
      )}
      {readable && big && <TextSheet name={b.name} text={new TextDecoder().decode(media!.bytes)} url={media!.url} onClose={() => setBig(false)} />}
      {b.caption && <figcaption class="bmedia-cap">{b.caption}</figcaption>}
    </figure>
  );
}
