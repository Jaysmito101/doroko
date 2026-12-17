import { useEffect, useRef, useState } from "preact/hooks";
import type { Block, ThreadPoll, ThreadSummary, Turn } from "../../shared/agentchat.ts";
import { fmtSize, rpc, toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { liveActive, useLiveEvents } from "../live.ts";
import { Badge, Notice } from "../ui.tsx";
import { type Outgoing } from "./composer.tsx";
import { uploadImage } from "./images.ts";
import { Lightbox, WorkspaceImage } from "./image.tsx";
import { Markdown } from "./Markdown.tsx";
import { ToolCard } from "./toolcard.tsx";
import { AskCard, NoticeCard, ProgressBar, ScheduledCard } from "./bridgeblocks.tsx";
import { href } from "../router.ts";

type ToolBlock = Extract<Block, { k: "tool" }>;

/** A thumbnail of an image sent earlier, fetched from the device when it scrolls into existence. Click to enlarge. */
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

/** The person's message: their words with tagged files picked out, and chips for attached images. */
export function UserMessage({ turn, devId }: { turn: Turn; devId: string }) {
  const parts = turn.prompt.split(/(@[^\s@]+)/g);
  return (
    <div class="msg msg-user">
      <div class="bubble">
        {turn.attachments.length > 0 && (
          <div class="chips">{turn.attachments.map((a) => <Attached key={a.id} devId={devId} id={a.id} name={a.name} size={a.size} />)}</div>
        )}
        {turn.via === "schedule" && <div class="via"><Icon name="history" size={12} />Scheduled run</div>}
        {turn.via === "steer" && <div class="via"><Icon name="send" size={12} />Steered</div>}
        <p>{parts.map((p, i) => (p.startsWith("@") && p.length > 1 ? <span class="mention" key={i}>{p}</span> : p))}</p>
      </div>
    </div>
  );
}

/** A run of consecutive tool calls. Short runs are listed; long ones fold into one line you can open. */
function ToolGroup({ tools, running }: { tools: ToolBlock[]; running: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  if (tools.length <= 3) return <div class="tools">{tools.map((t) => <ToolCard key={t.id} {...t} />)}</div>;
  const isOpen = open ?? running; // open while it is happening, folded once it is done
  const active = tools.filter((t) => t.status === "running").length, failed = tools.filter((t) => t.status === "error").length;
  return (
    <div class="tools">
      <button type="button" class="tools-fold" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
        <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={14} />
        <span>{tools.length} tool calls</span>
        {active > 0 && <Badge tone="accent">{active} running</Badge>}
        {failed > 0 && <Badge tone="danger">{failed} failed</Badge>}
      </button>
      {isOpen && tools.map((t) => <ToolCard key={t.id} {...t} />)}
    </div>
  );
}

/** Copy the reply's text, and (for a failed or stopped reply on the latest message) ask again. */
const short = (n: number) => (n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(n >= 10_000 ? 0 : 1) + "k" : String(n));
/** "12s · 1.2k in · 340 out · $0.02": what the reply took, as far as the agent said. */
export function usageLine(turn: Turn): string {
  const parts: string[] = [];
  if (turn.endedAt && turn.startedAt) { const s = Math.max(0, Math.round((turn.endedAt - turn.startedAt) / 1000)); parts.push(s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`); }
  const u = turn.usage;
  if (u && (u.input || u.output)) { parts.push(`${short(u.input)} in`, `${short(u.output)} out`); if (u.cost) parts.push("$" + (u.cost < 0.01 ? u.cost.toFixed(4) : u.cost.toFixed(2))); }
  return parts.join(" · ");
}

function ReplyActions({ turn, onRetry }: { turn: Turn; onRetry?: () => void }) {
  const text = turn.blocks.filter((b): b is Extract<Block, { k: "text" }> => b.k === "text").map((b) => b.text).join("\n\n").trim();
  const [copied, setCopied] = useState(false);
  const meta = usageLine(turn);
  if (!text && !onRetry && !meta) return null;
  const copy = async () => { try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { toast("Could not copy", true); } };
  return (
    <div class="reply-actions">
      {text && <button type="button" class="btn btn-ghost btn-sm" onClick={copy}><Icon name={copied ? "check" : "copy"} size={14} />{copied ? "Copied" : "Copy"}</button>}
      {onRetry && <button type="button" class="btn btn-ghost btn-sm" onClick={onRetry}><Icon name="refresh" size={14} />Try again</button>}
      {meta && <span class="usage faint xs" title="Time taken and what the agent reported using">{meta}</span>}
    </div>
  );
}

/** One agent reply: text (as markdown, with images it points at), tool calls, errors, and a pulse while it is still going. */
export function AssistantMessage({ turn, devId, wsId, threadId, onRetry }: { turn: Turn; devId: string; wsId: string; threadId: string; onRetry?: () => void }) {
  const running = turn.state === "running";
  const out: preact.ComponentChildren[] = [];
  for (let i = 0; i < turn.blocks.length; i++) {
    const b = turn.blocks[i]!;
    if (b.k === "text") { if (b.text) out.push(<Markdown key={i} text={b.text} img={(path, alt) => <WorkspaceImage devId={devId} wsId={wsId} path={path} alt={alt} />} />); }
    else if (b.k === "error") out.push(<Notice key={i} tone="danger">{b.text}</Notice>);
    else if (b.k === "ask") out.push(<AskCard key={"a" + b.id} b={b} devId={devId} threadId={threadId} />);
    else if (b.k === "notice") out.push(<NoticeCard key={i} b={b} />);
    else if (b.k === "progress") { if (running && !b.done) out.push(<ProgressBar key="progress" b={b} />); }
    else if (b.k === "scheduled") out.push(<ScheduledCard key={"s" + b.id} b={b} toolsHref={href(["d", devId, "tools"], { tab: "schedules" })} />);
    else {
      const group: ToolBlock[] = [b]; const at = i;
      while (turn.blocks[i + 1]?.k === "tool") group.push(turn.blocks[++i] as ToolBlock);
      out.push(<ToolGroup key={"t" + at} tools={group} running={running} />);
    }
  }
  const last = turn.blocks[turn.blocks.length - 1];
  const asking = turn.blocks.some((b) => b.k === "ask" && b.state === "waiting");
  return (
    <div class="msg msg-agent">
      <div class="reply">
        {out}
        {running && <div class="working" role="status" aria-live="polite"><span class="dots"><i /><i /><i /></span>{asking ? "Waiting for your answer…" : last?.k === "tool" && last.status === "running" ? `Running ${last.name}…` : "Working…"}</div>}
        {turn.state === "stopped" && <div class="faint small">{turn.interrupted === "steer" ? "Interrupted: redirected by your next message." : "Stopped."}</div>}
        {!running && <ReplyActions turn={turn} onRetry={turn.state === "done" ? undefined : onRetry} />}
        {!running && turn.blocks.length === 0 && turn.state !== "stopped" && <div class="faint small">No reply.</div>}
      </div>
    </div>
  );
}

/** Upload attached images, then start (or continue) a turn. Returns the thread summary, or null if it failed (already reported). */
export async function sendMessage(devId: string, wsId: string, o: Outgoing, a: { agent: string; thread?: string; model?: string; effort?: string; steer?: boolean }): Promise<ThreadSummary | null> {
  try {
    const ids: string[] = [];
    for (const im of o.images) ids.push(await uploadImage(devId, im.blob));
    return await rpc<ThreadSummary>(devId, "chat.send", {
      ws: wsId, agent: a.agent, prompt: o.text, ...(a.thread ? { thread: a.thread } : {}), ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}),
      ...(ids.length ? { images: ids } : {}), ...(o.mentions.length ? { mentions: o.mentions } : {}), ...(a.steer ? { steer: true } : {}),
    });
  } catch (e) {
    const m = (e as Error).message;
    toast(a.steer && /still answering|invalid request/.test(m) ? "This device's daemon cannot steer yet: update it, or stop the agent and send again" : m, true);
    return null;
  }
}

/**
 * Follows one thread: loads it, then refetches only what changed, whenever the device says it did (live) or on a timer if the live
 * connection is down. Keeps the view pinned to the newest text while you are at the bottom, and lets you scroll up undisturbed.
 */
export function useThread(devId: string, wsId: string, threadId: string) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [meta, setMeta] = useState<ThreadSummary | null>(null);
  const [error, setError] = useState("");
  const rev = useRef(0);
  const busy = useRef(false), again = useRef(false);
  const alive = useRef(true);
  const running = useRef(false);
  const last = useRef(0); // when we last asked

  const poll = async () => {
    if (busy.current) { again.current = true; return; }
    busy.current = true; last.current = Date.now();
    try {
      do {
        again.current = false;
        const r = await rpc<ThreadPoll>(devId, "chat.thread", { thread: threadId, rev: rev.current });
        if (!alive.current) return;
        rev.current = r.rev; running.current = r.thread.running; setMeta(r.thread); setError("");
        if (r.turns.length) setTurns((cur) => { const m = new Map(cur.map((t) => [t.id, t])); for (const t of r.turns) m.set(t.id, t); return [...m.values()].sort((a, b) => a.startedAt - b.startedAt); });
      } while (again.current && alive.current);
    } catch (e) { if (alive.current) setError((e as Error).message); }
    finally { busy.current = false; }
  };

  useEffect(() => {
    alive.current = true; rev.current = 0; setTurns([]); setMeta(null); setError(""); running.current = false;
    void poll();
    // The timer is the fallback for when the live hints are not arriving; with them, it only double-checks now and then.
    const t = setInterval(() => { if (!document.hidden && (!liveActive() || Date.now() - last.current > 8000)) void poll(); }, 1500);
    return () => { alive.current = false; clearInterval(t); };
  }, [devId, wsId, threadId]);

  // A burst of hints is at most ~2 refetches a second (the server limits how many messages one connection may send).
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLiveEvents((e) => {
    if (e.t !== "changed" || e.dev !== devId || e.ws !== wsId || e.ev !== "chat" || pending.current) return;
    pending.current = setTimeout(() => { pending.current = undefined; void poll(); }, Math.max(100, 450 - (Date.now() - last.current)));
  }, [devId, wsId, threadId]);

  return { turns, meta, error, refresh: poll };
}

/** The scrolling message list. Follows new text while you are at the bottom; shows a "latest" button when you have scrolled up. */
export function Transcript({ turns, devId, wsId, threadId, onRetry }: { turns: Turn[]; devId: string; wsId: string; threadId: string; onRetry?: (turn: Turn) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(true);
  const stickRef = useRef(true);
  const sig = turns.map((t) => t.rev + ":" + t.state).join(",");
  useEffect(() => { if (stickRef.current) requestAnimationFrame(() => { const b = box.current; if (b) b.scrollTop = b.scrollHeight; }); }, [sig]);
  const onScroll = () => { const b = box.current!; const near = b.scrollHeight - b.scrollTop - b.clientHeight < 80; stickRef.current = near; setStuck(near); };
  return (
    <div class="transcript-wrap">
      <div class="transcript" ref={box} onScroll={onScroll} role="log" aria-live="off" aria-label="Conversation">
        {turns.map((t) => (
          <div class="turn" key={t.id}>
            <UserMessage turn={t} devId={devId} />
            <AssistantMessage turn={t} devId={devId} wsId={wsId} threadId={threadId} onRetry={onRetry && t === turns[turns.length - 1] ? () => onRetry(t) : undefined} />
          </div>
        ))}
      </div>
      {!stuck && <button type="button" class="btn btn-sm jump" onClick={() => { const b = box.current!; b.scrollTo({ top: b.scrollHeight, behavior: "smooth" }); }}><Icon name="arrow-down" size={14} /> Latest</button>}
    </div>
  );
}
