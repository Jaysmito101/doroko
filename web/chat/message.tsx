import { PollCard } from "./pollcard.tsx";
import { isChannel } from "../../shared/channel.ts";
import { Preview } from "../local.tsx";
import type { ComponentChildren } from "preact";
import { useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Block, BranchOrigin, BranchView, Turn } from "../../shared/agentchat.ts";
import { fmtSize, rpc, toast } from "../api.ts";
import { Icon, type IconName } from "../icons.tsx";
import { Menu } from "../menu.tsx";
import { go, href } from "../router.ts";
import { IconButton, Notice } from "../ui.tsx";
import { type Part, changedFiles, describe, duration, foldWork, latestPlan, lineCounts, partsOf, previewUrls } from "./activity.ts";
import { AskCard, MediaCard, NoticeCard, ProgressBar, ScheduledCard } from "./bridgeblocks.tsx";
import { Lightbox, WorkspaceImage } from "./image.tsx";
import { Markdown } from "./Markdown.tsx";
import { NestMark, OpenThread, levelClass } from "./nest.tsx";
import { useSmoothText } from "./smooth.ts";
import { useWord } from "./words.ts";
import { PlanList, Steps } from "./steps.tsx";
import { WidgetCard } from "./widget.tsx";
import { createPortal } from "preact/compat";
import { AskVoice, ProfileOf, ReactButton, Reactions, RefAvatar, usePeople } from "../persona.tsx";
import { handleOf, type PersonaRef, refOf } from "../../shared/persona.ts";
import { AgentMark } from "./threadlist.tsx";
import { isNew, useUnread } from "../unread.ts";
import { MoveToThread } from "./movethread.tsx";
import { CHANNEL_WS } from "../../shared/channel.ts";
import { type HelperBlock, useHelperTurn } from "../agents.tsx";
import { FormCard, PlanSignoff, ReviewCard, SecretCard } from "./askcards.tsx";
import { ProcessCard } from "./processcard.tsx";
import { CheckpointCard, WaitCard } from "./runcards.tsx";

/** Where a conversation lives: what its messages need to fetch images, answer questions and link to files. `root` is the workspace's folder. */
export type Place = { devId: string; wsId: string; threadId: string; root?: string; /** Whose conversation it is: who speaks where no other agent does. */ who?: Speaker };
export type Speaker = { name: string; agent?: string; persona?: PersonaRef };
const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : undefined);
export const fileHref = (at: Place, p: string, line?: number) => href(["d", at.devId, "w", at.wsId, "files"], { view: "file", path: p, dir: dirOf(p), ...(line ? { line: String(line) } : {}) });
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

/** Above everything anyone says, the same for all: a face, a name, the time, and what you can do with it. */
const Head = ({ face, name, onWho, more, time, children }: { face: ComponentChildren; name: string; /** The face and the name open its profile. */ onWho?: () => void; more?: ComponentChildren; time?: number; children?: ComponentChildren }) => <div class="msg-head">
  {onWho ? <button type="button" class="msg-who" title={`Open ${name}'s profile`} onClick={onWho}>{face}<b class="truncate">{name}</b></button> : <>{face}<b class="truncate">{name}</b></>}{more && <span class="msg-more truncate">{more}</span>}
  {!!time && <time class="faint" dateTime={new Date(time).toISOString()} title={new Date(time).toLocaleString()}>{clock(time)}</time>}{children}
</div>;
const Face = ({ icon, you }: { icon: IconName; you?: boolean }) => <span class={"mark" + (you ? " mark-you" : "")} aria-hidden="true"><Icon name={icon} size={13} /></span>;

/** Who a message between agents is for, after the name of who wrote it. */
const To = ({ dev, name, p }: { dev: string; name: string; p?: PersonaRef }) => <span class="msg-to"><Icon name="arrow-right" size={12} /><span class="sr-only">to</span>{p && <RefAvatar dev={dev} p={p} size={16} />}<span class="truncate">{name}</span></span>;
/** The agent another one named as the sender (a turn only keeps its name). */
const useAgent = (dev: string, name?: string) => { const p = usePeople(dev, !!name).find((x) => x.name === name); return p && refOf(p); };

const VIA: Record<Exclude<NonNullable<Turn["via"]>, "persona" | "round" | "call">, [IconName, string]> = { resume: ["refresh", "Continued after usage reset"], schedule: ["calendar", "Scheduled"], queue: ["calendar", "From the calendar"], handover: ["share", "Handover"], steer: ["send", "Steered"], widget: ["sidebar", "From a widget"], compact: ["minimize", "Compacted"], agent: ["agent", "From an agent"], event: ["history", "Something the agent waited for"], answer: ["check", "Your answer"] };

/** Your message. A long one is cut to a few lines until you open it. `onEdit` puts its words back in the message box. */
export function UserMessage({ turn, at, onEdit, threads, onThread }: { turn: Turn; at: Place; onEdit?: (text: string) => void; threads?: BranchView[]; onThread?: (open?: string) => void }) {
  const devId = at.devId, poll = turn.blocks.find((b): b is Extract<Block, { k: "poll" }> => b.k === "poll" && !!turn.message);
  const asked = turn.via === "agent", long = asked ? turn.prompt.length > 480 || turn.prompt.split("\n").length > 6 : turn.prompt.length > 900 || turn.prompt.split("\n").length > 14;
  const [open, setOpen] = useState(false), from = useAgent(devId, asked ? turn.by : undefined), to: Speaker | undefined = turn.persona ? { name: turn.persona.name, persona: turn.persona } : at.who, [profile, setProfile] = useState(false);
  const via = turn.via && turn.via !== "persona" && turn.via !== "round" && turn.via !== "call" && VIA[turn.via];
  const auto = !!turn.via && ["resume", "schedule", "handover", "widget", "compact", "event"].includes(turn.via), spot = { dev: devId, thread: at.threadId, turn, on: "ask" as const }; // nobody typed those
  return (
    <div class={"msg msg-user" + (asked ? " asked" : "")} style={from && { "--hue": String(from.hue) }}>
      {profile && from && createPortal(<ProfileOf who={from} onClose={() => setProfile(false)} />, document.body)}
      <Head face={from ? <RefAvatar dev={devId} p={from} size={22} /> : <Face icon={auto && via ? via[0] : asked ? "agent" : "user"} you={!auto && !asked} />} name={asked ? turn.by ?? "An agent" : auto && via ? via[1] : "You"} onWho={from && (() => setProfile(true))} more={asked ? to && <To dev={devId} name={to.name} p={to.persona} /> : !auto && via && via[1]} time={turn.startedAt}>
        <div class="msg-tools">
          {at.who && <ReactButton {...spot} />}
          <CopyButton text={turn.prompt} label="Copy message" />
          {onThread && !threads?.length && <IconButton icon="thread" label="Start a thread from your message" onClick={() => onThread()} />}
          {onEdit && !turn.message?.poll && <IconButton icon="pencil" label="Edit and send again" onClick={() => onEdit(turn.prompt)} />}
        </div>
      </Head>
      {turn.attachments.length > 0 && <div class="atts">{turn.attachments.map((a) => a.file ? <span key={a.id} class="chip"><Icon name="file" size={12} />{a.name} · {fmtSize(a.size)}</span> : <Attached key={a.id} devId={devId} id={a.id} name={a.name} size={a.size} />)}</div>}
      {poll ? <PollCard b={poll} devId={devId} threadId={at.threadId} /> : <div class="bubble">
        <p class={long && !open ? "clamped" : ""}>{turn.prompt.split(/(@[^\s@]+)/g).map((p, i) => (p.startsWith("@") && p.length > 1 ? <span class="mention" key={i}>{p}</span> : p))}</p>
        {long && <button type="button" class="more-text" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show more"}</button>}
      </div>}
      <Reactions {...spot} can={!!at.who} />
      {!!threads?.length && onThread && <ThreadChip threads={threads} onOpen={onThread} />}
    </div>
  );
}

export function ThreadOpeningMessage({ message, at, onOpen }: { message: BranchOrigin; at: Place; onOpen?: () => void }) {
  return <div class="thread-opening-message">
    {onOpen && <button type="button" class="chat-origin" onClick={onOpen}>Original message</button>}
    <div class="msg">
      <Head name={message.name} face={<Face icon={message.name === "You" ? "user" : "message"} you={message.name === "You"} />} time={message.at} />
      {!!message.attachments?.length && <div class="atts">{message.attachments.map((a) => a.file ? <span key={a.id} class="chip"><Icon name="file" size={12} />{a.name} · {fmtSize(a.size)}</span> : <Attached key={a.id} devId={at.devId} id={a.id} name={a.name} size={a.size} />)}</div>}
      {message.text && (message.name === "You" ? <div class="bubble"><p>{message.text}</p></div> : <div class="reply"><Markdown text={message.text} fileHref={(path) => fileHref(at, path)} /></div>)}
      {message.media?.map((b) => <MediaCard key={b.id} devId={at.devId} b={b} />)}
    </div>
  </div>;
}

const short = (n: number) => (n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(n >= 10_000 ? 0 : 1) + "k" : String(n));
/** "12s · 1.2k in · 40k cached · 340 out · $0.02": what the reply took, as far as the agent said. */
export function usageLine(turn: Turn): string {
  const parts: string[] = [], u = turn.usage;
  if (turn.model) parts.push(turn.effort ? `${turn.model} · ${turn.effort}` : turn.model);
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

/** What the agent is doing: the real step when there is one, otherwise a changing word. Screen readers hear the plain one, once. */
function Doing({ what, writing, from }: { what?: string; writing: boolean; from: number }) {
  const mood = writing ? "Writing" : "Thinking", word = useWord(mood, from, !what), shown = what ?? word;
  return <><span class="sr-only">{what ?? mood}</span><span class="doing truncate" key={shown} aria-hidden="true"><span class="shimmer">{shown}</span></span></>;
}

/** A link an agent gives to another chat on the same device. */
const chatLinks = (text: string, dev: string) => text.replace(/\(doroko-chat:([\w-]{1,32})\/([0-9a-f]{16})\)/g, (_m, ws: string, id: string) => `(${location.origin}${location.pathname}${href(["c", dev, ws, id])})`);
function Text({ text, live, at }: { text: string; live: boolean; at: Place }) {
  const [img, link] = useMemo(() => [(path: string, alt: string) => <WorkspaceImage devId={at.devId} wsId={at.wsId} path={path} alt={alt} />, (p: string) => fileHref(at, p)] as const, [at.devId, at.wsId, at.threadId, at.root]);
  return <div class={"said" + (live ? " streaming" : "")}><Markdown text={chatLinks(useSmoothText(text, live), at.devId)} img={img} fileHref={link} /></div>;
}

/**
 * What a reply changed: its files as links, about how many lines, and what to do next: look at the diff, commit them, or undo the reply
 * (the device puts those files back as they were when it started; see daemon/turnundo.ts).
 */
function ChangeCard({ turn, files, at }: { turn: Turn; files: string[]; at: Place }) {
  const [all, setAll] = useState(false), [busy, setBusy] = useState(false);
  const inside = files.filter((f) => !/^(\/|[A-Za-z]:)/.test(f)), shown = all ? inside : inside.slice(0, 6);
  if (!inside.length) return null;
  const { add, del } = lineCounts(turn.blocks);
  const git = (q: Record<string, string>) => go(["d", at.devId, "w", at.wsId, "git"], q);
  const commit = async () => {
    setBusy(true);
    try { await rpc(at.devId, "git.stage", { ws: at.wsId, paths: inside }); git({ g: "changes" }); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const undo = async () => {
    if (!confirm(`Undo this reply? ${inside.length === 1 ? inside[0] : `Its ${inside.length} files`} go back to how they were when it started; files it created are removed. Later changes to those same files are lost too.`)) return;
    setBusy(true);
    try {
      const r = await rpc<{ restored: string[]; removed: string[]; skipped: string[] }>(at.devId, "chat.undo", { thread: at.threadId, turn: turn.id });
      toast(`Undone: ${r.restored.length + r.removed.length} file${r.restored.length + r.removed.length === 1 ? "" : "s"} put back${r.skipped.length ? `, ${r.skipped.length} left as they are` : ""}`);
    } catch (e) { toast(/invalid request|unknown method/i.test((e as Error).message) ? "Update this device's daemon to undo replies" : (e as Error).message, true); }
    finally { setBusy(false); }
  };
  const u = turn.undone;
  return (
    <div class={"change-card" + (u ? " undone" : "")}>
      <div class="change-head">
        <Icon name="changes" size={14} />
        <span class="change-title">{u ? "Undone" : "Changed"} {inside.length} file{inside.length === 1 ? "" : "s"}</span>
        {!u && (add > 0 || del > 0) && <span class="change-lines"><span class="add">+{add}</span> <span class="del">−{del}</span></span>}
        <span class="grow" />
        {!u && <>
          <button type="button" class="btn btn-ghost btn-sm" onClick={() => git({ g: "changes" })}>Diff</button>
          <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={() => void commit()} title="Stage these files and open the commit box">Commit…</button>
          {turn.snapshot && <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={() => void undo()} title="Put these files back as they were before this reply">Undo</button>}
        </>}
      </div>
      {u && <p class="faint xs">{u.restored + u.removed} put back {new Date(u.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}{u.skipped.length ? ` · left as they were: ${u.skipped.join(", ")}` : ""}</p>}
      <div class="changed">
        {shown.map((f) => <a class="file-chip" key={f} href={fileHref(at, f)} title={f}><Icon name="file" size={12} />{f.split("/").pop()}</a>)}
        {inside.length > shown.length && <button type="button" class="file-chip" onClick={() => setAll(true)}>+{inside.length - shown.length} more</button>}
      </div>
    </div>
  );
}

/** The agent's plan for this reply, as a checklist: open while it works, folded to a count once everything is done. */
function PlanCard({ turn, running }: { turn: Turn; running: boolean }) {
  const plan = latestPlan(turn.blocks);
  const done = plan?.filter((p) => p.state === "done").length ?? 0;
  const [open, setOpen] = useState<boolean | null>(null);
  if (!plan) return null;
  const shown = open ?? (running || done < plan.length);
  return (
    <div class="plan-card">
      <button type="button" class="plan-head" aria-expanded={shown} onClick={() => setOpen(!shown)}>
        <Icon name="list" size={14} /><span>Plan</span><span class="faint">{done}/{plan.length} done</span>
        <span class="plan-meter" aria-hidden="true"><i class={`w${Math.round((done / plan.length) * 20) * 5}`} /></span>
        <Icon name="chevron-right" size={14} class={"chev" + (shown ? " open" : "")} />
      </button>
      {shown && <PlanList items={plan} />}
    </div>
  );
}

/**
 * An agent's reply. While it runs you see everything as it happens; once it is done, the working-out folds into one line above the answer.
 * A reply you watched stays open until the next message, so nothing jumps while you read.
 */
/** A reply's side threads: how many, how they stand, and the newest one's last words; opens the thread. */
function ThreadChip({ threads, onOpen }: { threads: BranchView[]; onOpen: (id: string) => void }) {
  const turns = threads.reduce((n, k) => n + k.turns, 0), live = threads.some((k) => k.running), open = useContext(OpenThread), since = useUnread();
  const first = threads.slice(0, 3), more = open && threads.slice(3).find((k) => k.id === open.id); // the open one is always among those shown
  return (
    <div class="thread-chips">
      {(more ? [...first.slice(0, 2), more] : first).map((k) => (
        <button type="button" key={k.id} class={"thread-chip" + (k.running ? " is-running" : "") + (k.id === open?.id ? " is-open " + levelClass(open.level) : "")} aria-current={k.id === open?.id ? "true" : undefined} onClick={() => onOpen(k.id)} title={k.title}>
          {k.id === open?.id ? <NestMark level={open.level} size={14} /> : <Icon name="thread" size={13} />}
          <span class="thread-chip-n">{k.turns} {k.turns === 1 ? "reply" : "replies"}</span>
          {k.id !== open?.id && isNew(k, since) && <span class="new-tag">New</span>}
          {k.id === open?.id && <span class="thread-chip-open">open <Icon name="arrow-right" size={12} /></span>}
          {(k.waiting || k.running) && <span class={k.waiting ? "warn-text" : "faint"}>{k.waiting ? "needs your answer" : "working…"}</span>}
          {k.resolved && <span class="faint">resolved</span>}
        </button>
      ))}
      {threads.length > 3 && <span class="faint xs">+{threads.length - 3} more threads · {turns} replies{live ? " · working" : ""}</span>}
    </div>
  );
}

const HELPER = { waiting: "Getting a helper", running: "Helper at work", done: "Helper finished", error: "Helper failed", stopped: "Helper stopped" } as const;
/** What an agent's helper did for it: folded, with its steps and report inside. */
function HelperCard({ b, at }: { b: HelperBlock; at: Place }) {
  const [open, setOpen] = useState(false), turn = useHelperTurn(at.devId, b, open || b.state === "running"), asks = turn?.blocks.some((x) => x.k === "ask" && x.state === "waiting");
  return <div class="helper-card">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
      <b class={asks ? "warn-text" : b.state === "running" ? "live-text" : ""}>{asks ? "Helper needs your answer" : HELPER[b.state]}</b><span class="faint small truncate">{b.task}</span></button>
    {open && <div class="helper-body"><p class="small">{b.task}</p>{turn ? <Reply turn={turn} at={{ ...at, threadId: b.thread, who: undefined }} latest={false} /> : <p class="faint small">{b.thread ? "Loading its steps…" : "Its steps are on the device the chat is on."}</p>}</div>}
  </div>;
}
type ReplyProps = { turn: Turn; at: Place; latest: boolean; compactWork?: boolean; scheduledTask?: string; onRetry?: () => void;
  threads?: BranchView[]; onThread?: (open?: string) => void; onSendBack?: (direct: boolean) => void };
export function AssistantMessage(p: ReplyProps) {
  const { turn, threads, onThread } = p;
  if (turn.message?.poll) return null; // shown as your message
  if (turn.discussion && !turn.persona) return null;
  const left = !!turn.left?.length && <p class="left-note"><span class="faces">{turn.left.slice(0, 6).map((x) => <RefAvatar key={x.id} dev={p.at.devId} p={x} size={16} />)}</span><span>{turn.left.length > 3 ? `${turn.left.length} agents` : turn.left.map((x) => x.name).join(" and ")} left this chat. Tag {turn.left.length > 1 ? "them" : `@${handleOf(turn.left[0]!.name)}`} to bring {turn.left.length > 1 ? "them " : ""}back.</span></p>;
  // Nothing was said: its reaction is on the message, and who read it is one line, without an empty reply around it.
  if (turn.quiet && !turn.blocks.length && !threads?.length) return left || turn.seen?.length && !turn.message ? <div class="quiet-reply">{left}<Reactions dev={p.at.devId} thread={p.at.threadId} turn={turn} can={!!p.at.who} /></div> : null;
  if (turn.via !== "call") return left ? <>{left}<Reply {...p} /></> : <Reply {...p} />;
  return threads?.length && onThread ? <div class="reply"><ThreadChip threads={threads} onOpen={(id) => onThread(id)} /></div> : null; // answered in the side thread
}
function Reply({ turn, at, latest, compactWork, scheduledTask, onRetry, threads, onThread, onSendBack }: ReplyProps) {
  const [moving, setMoving] = useState(false);
  const running = turn.state === "running" && !turn.held;
  const [showTask, setShowTask] = useState(false);
  const watched = useRef(running), [profile, setProfile] = useState(false), asker = turn.via === "agent" && turn.by !== "Scheduled task" ? turn.by : undefined, askedBy = useAgent(at.devId, asker);
  if (running) watched.current = true;
  const [picked, setPicked] = useState<boolean | null>(null);
  const parts = partsOf(turn.blocks.some((b) => b.k === "poll") ? turn.blocks.filter((b) => b.k !== "text") : turn.blocks), last = turn.blocks[turn.blocks.length - 1];
  const { work, steps, shown } = running ? { work: [], steps: [], shown: parts } : foldWork(parts, compactWork ? 1 : undefined);
  const open = picked ?? (!compactWork && watched.current && latest);

  const draw = (p: Part): ComponentChildren => {
    const isLast = p === parts[parts.length - 1];
    if (p.t === "text") return <Text key={p.key} text={p.text} live={running && isLast} at={at} />;
    if (p.t === "steps") return <Steps key={p.key} steps={p.steps} live={running && isLast} devId={at.devId} root={at.root} link={(f, l) => fileHref(at, f, l)} />;
    const b = p.b;
    switch (b.k) {
      case "error": return <Notice key={p.key} tone="danger">{b.text}</Notice>;
      case "ask": {
        const props = { key: p.key, b, devId: at.devId, threadId: at.threadId };
        return b.kind === "form" ? <FormCard {...props} /> : b.kind === "plan" ? <PlanSignoff {...props} /> : b.kind === "review" ? <ReviewCard {...props} /> : b.kind === "secret" ? <SecretCard {...props} /> : <AskCard {...props} reply={turn.id} live={running} />;
      }
      case "process": return <ProcessCard key={p.key} b={b} devId={at.devId} threadId={at.threadId} />;
      case "checkpoint": return <CheckpointCard key={p.key} b={b} devId={at.devId} threadId={at.threadId} running={running} />;
      case "poll": return <PollCard key={p.key} b={b} devId={at.devId} threadId={at.threadId} />;
      case "wait": return <WaitCard key={p.key} b={b} devId={at.devId} threadId={at.threadId} />;
      case "helper": return <HelperCard key={p.key} b={b} at={at} />;
      case "notice": return <NoticeCard key={p.key} b={b} />;
      case "scheduled": return <ScheduledCard key={p.key} b={b} />;
      case "media": return <MediaCard key={p.key} b={b} devId={at.devId} />;
      case "widget": return <WidgetCard key={p.key} b={b} threadId={at.threadId} devId={at.devId} root={at.root} link={(f, l) => fileHref(at, f, l)} />;
      case "progress": return running && !b.done ? <ProgressBar key={p.key} b={b} /> : null;
    }
  };

  const stopIt = (icon: IconName, label: string) => <IconButton icon={icon} class="agent-stop" label={label} onClick={() => { rpc(at.devId, "chat.stopTurn", { thread: at.threadId, turn: turn.id }).catch((e) => toast((e as Error).message, true)); }} />;
  const text = turn.blocks.filter((b): b is Extract<Block, { k: "text" }> => b.k === "text").map((b) => b.text).join("\n\n").trim();
  const asking = turn.blocks.some((b) => b.k === "ask" && b.state === "waiting");
  const now = last?.k === "tool" && last.status === "running" ? describe(last, at.root) : null;
  const usage = turn.via === "persona" ? "" : usageLine(turn), ended = turn.via === "persona" ? turn.startedAt : turn.endedAt, speaker: Speaker | undefined = turn.persona ? { name: turn.persona.name, persona: turn.persona } : at.who, failed = steps.filter((s) => s.status === "error").length;
  return (
    <div class={"msg reply" + (running ? " is-live" : watched.current && latest && turn.state === "done" ? " landed" : "")}>
      {speaker && <Head face={speaker.persona ? <RefAvatar dev={at.devId} p={speaker.persona} size={22} /> : <AgentMark agent={speaker.agent ?? ""} name={speaker.name} />} name={speaker.name} onWho={speaker.persona && (() => setProfile(true))} more={turn.via === "persona" ? !isChannel({ ws: at.wsId }) && "out of the blue" : asker && <To dev={at.devId} name={asker} p={askedBy} />} time={turn.state === "running" ? 0 : ended}>
        {scheduledTask !== undefined && <button type="button" class="desk-meta-toggle desk-scheduled" aria-expanded={showTask} onClick={() => setShowTask(!showTask)}>
          <Icon name="calendar" size={12} /> Scheduled
        </button>}
      </Head>}
      {showTask && scheduledTask && <p class="desk-task-detail">{scheduledTask}</p>}
      {profile && speaker?.persona && createPortal(<ProfileOf who={speaker.persona} onClose={() => setProfile(false)} />, document.body)}
      {turn.state === "running" && turn.held && <div class="agent-wait" role="status"><i aria-hidden="true" /><span>{turn.held}</span>{stopIt("x", "Never mind: take it out of the queue")}</div>}
      <PlanCard turn={turn} running={running} />
      {work.length > 0 && <>
        <button type="button" class="work" aria-expanded={open} onClick={() => setPicked(!open)}>
          <Icon name="chevron-right" size={14} class={"chev" + (open ? " open" : "")} />
          <span>Worked for {duration(turn.endedAt - turn.startedAt)}</span><span class="faint">{steps.length} {steps.length === 1 ? "step" : "steps"}{failed > 0 && `, ${failed} failed`}</span>
        </button>
        {open && <div class="work-body">{work.map(draw)}</div>}
      </>}
      {shown.map(draw)}
      {running && <div class={"working" + (asking ? " asking" : "")} role="status"><span class="spark" aria-hidden="true" /><Doing what={asking ? "Waiting for your answer" : now?.verb} writing={last?.k === "text"} from={turn.startedAt} /><Elapsed from={turn.startedAt} />{turn.guest && stopIt("stop", `Stop ${turn.persona?.name ?? "this reply"}`)}</div>}
      {!running && !turn.imported && <ChangeCard turn={turn} files={changedFiles(turn.blocks, at.root)} at={at} />}
      {!turn.imported && previewUrls(turn.blocks).map((u) => (
        <Preview key={u} dev={at.devId} url={u} />
      ))}
      {turn.state === "stopped" && <p class="faint small">{turn.interrupted === "steer" ? "Redirected by your next message." : "You stopped this reply."}</p>}
      {turn.overtaken && !turn.quiet && <p class="faint small">Written before the latest messages.</p>}
      {!running && !turn.held && turn.blocks.length === 0 && turn.state !== "stopped" && !turn.quiet && <p class="faint small">No reply.</p>}
      {!!threads?.length && onThread && <ThreadChip threads={threads} onOpen={(id) => onThread(id)} />}
      <Reactions dev={at.devId} thread={at.threadId} turn={turn} can={!!at.who} />
      {!running && (text || onRetry || usage || onThread) && <div class={"msg-tools reply-actions" + (latest ? " keep" : "")}>
        {at.who && text && <ReactButton dev={at.devId} thread={at.threadId} turn={turn} />}
        {text && <CopyButton text={text} label="Copy reply" />}
        {onThread && !threads?.length && turn.state !== "running" && <IconButton icon="thread" label="Open a side thread" onClick={() => onThread()} />}
        {at.wsId === CHANNEL_WS && turn.guest && text && !threads?.length && <IconButton icon="arrow-right" label="Move to a thread" onClick={() => setMoving(true)} />}
        {onSendBack && text && <Menu icon="arrow-left" label="Send this reply back to where the thread was opened" title="Send back to where it was opened" items={[
          { icon: "send", label: "Send now", hint: "queued if it is busy", onClick: () => onSendBack(true) },
          { icon: "pencil", label: "Edit in its message box first", onClick: () => onSendBack(false) },
        ]} />}
        {onRetry && <IconButton icon="refresh" label="Try again" onClick={onRetry} />}
        {usage && <span class="usage faint xs" title="Time taken and what the agent reported using">{usage}</span>}
      </div>}
      {latest && !running && <AskVoice dev={at.devId} thread={at.threadId} turn={turn} />}
      {moving && <MoveToThread at={at} turn={turn} onClose={() => setMoving(false)} />}
    </div>
  );
}
