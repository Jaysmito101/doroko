import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Block, Turn } from "../../shared/agentchat.ts";
import { fmtSize, rpc, toast } from "../api.ts";
import { Icon, type IconName } from "../icons.tsx";
import { href } from "../router.ts";
import { IconButton, Notice } from "../ui.tsx";
import { type Part, changedFiles, describe, duration, foldWork, partsOf } from "./activity.ts";
import { AskCard, MediaCard, NoticeCard, ProgressBar, ScheduledCard } from "./bridgeblocks.tsx";
import { Lightbox, WorkspaceImage } from "./image.tsx";
import { Markdown } from "./Markdown.tsx";
import { useSmoothText } from "./smooth.ts";
import { Steps } from "./steps.tsx";
import { WidgetCard } from "./widget.tsx";

/** Where a conversation lives: what its messages need to fetch images, answer questions and link to files. `root` is the workspace's folder. */
export type Place = { devId: string; wsId: string; threadId: string; root?: string };
const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : undefined);
const fileHref = (at: Place, p: string) => href(["d", at.devId, "w", at.wsId, "files"], { view: "file", path: p, dir: dirOf(p) });
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { toast("Could not copy", true); } };
  return <IconButton icon={done ? "check" : "copy"} label={done ? "Copied" : label} onClick={() => void copy()} />;
}

/** A thumbnail of an image sent earlier, fetched from the device. Click to enlarge. */
function Attached({ devId, id, name, size }: { devId: string; id: string; name: string; size: number }) {
  const [src, setSrc] = useState("");
  const [big, setBig] = useState(false);
  useEffect(() => {
    let alive = true;
    rpc<{ mime: string; data: string }>(devId, "chat.image", { id }).then((r) => { if (alive) setSrc(`data:${r.mime};base64,${r.data}`); }).catch(() => {});
    return () => { alive = false; };
  }, [devId, id]);
  if (!src) return <span class="chip"><Icon name="image" size={12} />{name} · {fmtSize(size)}</span>;
  return <>
    <button type="button" class="att" onClick={() => setBig(true)} aria-label={`Enlarge ${name}`}><img src={src} alt={name} /></button>
    {big && <Lightbox src={src} alt={name} onClose={() => setBig(false)} />}
  </>;
}

const VIA: Record<NonNullable<Turn["via"]>, [IconName, string]> = { schedule: ["calendar", "Scheduled"], queue: ["calendar", "From the calendar"], handover: ["share", "Handover"], steer: ["send", "Steered"], widget: ["sidebar", "From a widget"], compact: ["minimize", "Compacted"] };

/** Your message. A long one is cut to a few lines until you open it. `onEdit` puts its words back in the message box. */
export function UserMessage({ turn, devId, onEdit }: { turn: Turn; devId: string; onEdit?: (text: string) => void }) {
  const long = turn.prompt.length > 900 || turn.prompt.split("\n").length > 14;
  const [open, setOpen] = useState(false);
  const via = turn.via && VIA[turn.via];
  return (
    <div class="msg-user">
      {via && <div class="via"><Icon name={via[0]} size={12} />{via[1]}</div>}
      {turn.attachments.length > 0 && <div class="atts">{turn.attachments.map((a) => <Attached key={a.id} devId={devId} id={a.id} name={a.name} size={a.size} />)}</div>}
      <div class="bubble">
        <p class={long && !open ? "clamped" : ""}>{turn.prompt.split(/(@[^\s@]+)/g).map((p, i) => (p.startsWith("@") && p.length > 1 ? <span class="mention" key={i}>{p}</span> : p))}</p>
        {long && <button type="button" class="more-text" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show more"}</button>}
      </div>
      <div class="msg-tools">
        <time class="faint xs" dateTime={new Date(turn.startedAt).toISOString()} title={new Date(turn.startedAt).toLocaleString()}>{clock(turn.startedAt)}</time>
        <CopyButton text={turn.prompt} label="Copy message" />
        {onEdit && <IconButton icon="pencil" label="Edit and send again" onClick={() => onEdit(turn.prompt)} />}
      </div>
    </div>
  );
}

const short = (n: number) => (n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(n >= 10_000 ? 0 : 1) + "k" : String(n));
/** "12s · 1.2k in · 40k cached · 340 out · $0.02": what the reply took, as far as the agent said. */
export function usageLine(turn: Turn): string {
  const parts: string[] = [], u = turn.usage;
  if (turn.endedAt && turn.startedAt) parts.push(duration(turn.endedAt - turn.startedAt));
  if (u && (u.input || u.output || u.cached)) { parts.push(`${short(u.input)} in`, ...(u.cached ? [`${short(u.cached)} cached`] : []), `${short(u.output)} out`); if (u.cost) parts.push("$" + (u.cost < 0.01 ? u.cost.toFixed(4) : u.cost.toFixed(2))); }
  return parts.join(" · ");
}

/** Seconds since `from`, ticking. Its own component, so a second passing redraws two digits and not the conversation. */
function Elapsed({ from }: { from: number }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  return <span class="elapsed">{duration(Date.now() - from)}</span>;
}

function Text({ text, live, at }: { text: string; live: boolean; at: Place }) {
  return <Markdown text={useSmoothText(text, live)} img={(path, alt) => <WorkspaceImage devId={at.devId} wsId={at.wsId} path={path} alt={alt} />} fileHref={(p) => fileHref(at, p)} />;
}

/** The files a reply changed, as links: the part of the work you most want to look at. */
function ChangedFiles({ files, at }: { files: string[]; at: Place }) {
  const [all, setAll] = useState(false);
  const inside = files.filter((f) => !/^(\/|[A-Za-z]:)/.test(f)), shown = all ? inside : inside.slice(0, 5);
  if (!inside.length) return null;
  return (
    <div class="changed"><span class="faint xs">Changed</span>
      {shown.map((f) => <a class="file-chip" key={f} href={fileHref(at, f)} title={f}><Icon name="file" size={12} />{f.split("/").pop()}</a>)}
      {inside.length > shown.length && <button type="button" class="file-chip" onClick={() => setAll(true)}>+{inside.length - shown.length} more</button>}
    </div>
  );
}

/**
 * An agent's reply. While it runs you see everything as it happens; once it is done, the working-out folds into one line above the answer.
 * A reply you watched stays open until the next message, so nothing jumps while you read.
 */
export function AssistantMessage({ turn, at, latest, onRetry }: { turn: Turn; at: Place; latest: boolean; onRetry?: () => void }) {
  const running = turn.state === "running";
  const watched = useRef(running);
  if (running) watched.current = true;
  const [picked, setPicked] = useState<boolean | null>(null);
  const parts = partsOf(turn.blocks), last = turn.blocks[turn.blocks.length - 1];
  const { work, steps, shown } = running ? { work: [], steps: [], shown: parts } : foldWork(parts);
  const open = picked ?? (watched.current && latest);

  const draw = (p: Part): ComponentChildren => {
    const isLast = p === parts[parts.length - 1];
    if (p.t === "text") return <Text key={p.key} text={p.text} live={running && isLast} at={at} />;
    if (p.t === "steps") return <Steps key={p.key} steps={p.steps} live={running && isLast} root={at.root} />;
    const b = p.b;
    switch (b.k) {
      case "error": return <Notice key={p.key} tone="danger">{b.text}</Notice>;
      case "ask": return <AskCard key={p.key} b={b} devId={at.devId} threadId={at.threadId} />;
      case "notice": return <NoticeCard key={p.key} b={b} />;
      case "scheduled": return <ScheduledCard key={p.key} b={b} />;
      case "media": return <MediaCard key={p.key} b={b} devId={at.devId} />;
      case "widget": return <WidgetCard key={p.key} b={b} threadId={at.threadId} devId={at.devId} />;
      case "progress": return running && !b.done ? <ProgressBar key={p.key} b={b} /> : null;
    }
  };

  const text = turn.blocks.filter((b): b is Extract<Block, { k: "text" }> => b.k === "text").map((b) => b.text).join("\n\n").trim();
  const asking = turn.blocks.some((b) => b.k === "ask" && b.state === "waiting");
  const now = last?.k === "tool" && last.status === "running" ? describe(last, at.root) : null;
  const usage = usageLine(turn), failed = steps.filter((s) => s.status === "error").length;
  return (
    <div class="reply">
      {work.length > 0 && <>
        <button type="button" class="work" aria-expanded={open} onClick={() => setPicked(!open)}>
          <Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
          <span>Worked for {duration(turn.endedAt - turn.startedAt)}</span><span class="faint">{steps.length} steps{failed > 0 && `, ${failed} failed`}</span>
        </button>
        {open && <div class="work-body">{work.map(draw)}</div>}
      </>}
      {shown.map(draw)}
      {running && <div class="working" role="status"><span class="spark" aria-hidden="true" /><span class="shimmer truncate">{asking ? "Waiting for your answer" : now ? now.verb : last?.k === "text" ? "Writing" : "Thinking"}</span><Elapsed from={turn.startedAt} /></div>}
      {!running && <ChangedFiles files={changedFiles(turn.blocks, at.root)} at={at} />}
      {turn.state === "stopped" && <p class="faint small">{turn.interrupted === "steer" ? "Redirected by your next message." : "You stopped this reply."}</p>}
      {!running && turn.blocks.length === 0 && turn.state !== "stopped" && <p class="faint small">No reply.</p>}
      {!running && (text || onRetry || usage) && <div class={"msg-tools reply-actions" + (latest ? " keep" : "")}>
        {text && <CopyButton text={text} label="Copy reply" />}
        {onRetry && <IconButton icon="refresh" label="Try again" onClick={onRetry} />}
        {usage && <span class="usage faint xs" title="Time taken and what the agent reported using">{usage}</span>}
      </div>}
    </div>
  );
}
