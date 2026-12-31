import { handleOf, taggedIn } from "../../shared/persona.ts";
import { ChatParticipants, usePeople } from "../persona.tsx";
import { ChannelMark, ChannelSheet } from "../channel.tsx";
import { BoardSheet } from "../board.tsx";
import { isChannel } from "../../shared/channel.ts";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { QueuedView, ThreadSummary, ThreadTree, Turn } from "../../shared/agentchat.ts";
import { lazy } from "../lazy.tsx";
import { rpc, toast } from "../api.ts";
import { Icon, type IconName } from "../icons.tsx";
import { ChatAlerts, useSeenThread } from "../inbox.tsx";
import { useAlerts } from "../alerts.ts";
import { alertText, inQuiet, noticeHref } from "../../shared/alerts.ts";
import { Menu, type MenuItem } from "../menu.tsx";
import { notifyAgentDone, useFocusView } from "../prefs.ts";
import { closeLayer, go, linkedChat, openLayer, up, useRoute } from "../router.ts";
import { BarHeader, Button, Empty, ErrorBox, IconButton, Notice, Sheet, Spinner } from "../ui.tsx";
import { Composer, type Outgoing, type Prefill, type SlashCommand, quoted } from "./composer.tsx";
import { conversationMarkdown } from "./export.ts";
import { fileSuggester } from "./file-suggester.ts";
import { ContextSheet, GitChip, useGitStatus } from "./context.tsx";
import { FilePeek, peekTarget } from "./peek.tsx";
import { HandedOverNotice } from "./movedto.tsx";
import { type AgentChoice, type AgentInfo, AgentPicker, useAgentChoice } from "./picker.tsx";
import { Transcript, jumpPending, jumpTo, sendMessage, setResolved, useThread } from "./thread.tsx";
import { AgentMark } from "./threadlist.tsx";
import { closed, dragged, fitColumns, keep, type Kept, MAIN_MIN, opened, parsePath, pathText, placed } from "./columns.ts";
import { NestMark, OpenThread, levelClass } from "./nest.tsx";
import { lastOpenSide, rememberOpenSide } from "./threads.ts";
import { LocalMenu } from "../local.tsx";
import { MentorChip, openCheck, useMentorDefault } from "./mentor.tsx";
import { WorkspaceChip } from "./wschip.tsx";
import { toolSummary } from "../../shared/transcript.ts";

// Sheets: fetched when one is first opened
const UsageSheet = lazy(() => import("../agentusage.tsx").then((m) => m.UsageSheet));
const PollSheet = lazy(() => import("./pollcard.tsx").then((m) => m.PollSheet));
const ThreadMap = lazy(() => import("./threadmap.tsx").then((m) => m.ThreadMap));
const FollowUpSheet = lazy(() => import("./handover.tsx").then((m) => m.FollowUpSheet));
const HandoverSheet = lazy(() => import("./handover.tsx").then((m) => m.HandoverSheet));

/** Past this much active context, every message gets expensive: the header says so in warning colour. */
const CONTEXT_WARN = 150_000;
const tokens = (n: number) => (n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + "M" : n >= 1000 ? Math.round(n / 1000) + "k" : String(n));

/** Put a marker in the browser tab's title until the person comes back to the page. */
function markTitle() {
  if (!/^● /.test(document.title)) document.title = "● " + document.title;
  const clear = () => { if (!document.hidden) { document.title = document.title.replace(/^● /, ""); document.removeEventListener("visibilitychange", clear); } };
  document.addEventListener("visibilitychange", clear);
}

/** Choosing the model for the next message: a chip in the message box on wide screens, an entry behind "+" on phones, one sheet for both. */
function useModelPicker(choice: AgentChoice, installed: AgentInfo[], current?: string) {
  const [open, setOpen] = useState(false);
  const label = choice.modelId ? choice.label : current ?? "Default model";
  const item: MenuItem = { icon: "settings", label: "Model", hint: label, onClick: () => setOpen(true) };
  return {
    item,
    chip: <button type="button" class="model-chip" onClick={() => setOpen(true)} title="Choose the model for the next message"><span class="truncate">{label}</span><Icon name="chevron-down" size={12} /></button>,
    sheet: open && <Sheet title="Model for the next message" onClose={() => setOpen(false)}>
      <AgentPicker choice={choice} installed={installed} lockAgent />
      <Button block primary onClick={() => setOpen(false)}>Done</Button>
    </Sheet>,
  };
}

const continueLabel = "Auto-continue when usage limits reset";
function continueItem(checked: boolean, onChange: (enabled: boolean) => void): MenuItem {
  return { icon: checked ? "check" : "history", label: continueLabel, hint: checked ? "On" : "Off", onClick: () => onChange(!checked) };
}

/** In the message box's toolbar. Phones have it in the + menu instead. */
function ContinueButton({ checked, onChange, disabled }: { checked: boolean; onChange: (enabled: boolean) => void; disabled?: boolean }) {
  return <IconButton icon="history" class="composer-extra composer-toggle" label={`${continueLabel}: ${checked ? "on" : "off"}`} aria-pressed={checked} disabled={disabled} onClick={() => onChange(!checked)} />;
}

/** Only while a conversation is waiting for a limit to reset. */
function AutoContinue({ checked, onChange, wait, disabled }: {
  checked: boolean; onChange: (enabled: boolean) => void; wait: NonNullable<ThreadSummary["limitWait"]>; disabled?: boolean;
}) {
  const when = new Date(wait.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return <div class="auto-continue pending">
    <label title="Let this device continue this conversation after a usage limit, even with the browser closed.">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.currentTarget.checked)} />
      {continueLabel}
    </label>
    <span role="status">{wait.kind === "busy" ? "Waiting for a free agent slot" : wait.kind === "check" ? `Checking usage · ${when}` : `Resumes ${when}`}</span>
  </div>;
}

/** One open conversation. On a phone it has the whole screen; Back returns to the list. */
export function ThreadPane({ devId, wsId, root, base, threadId, installed, sideToggle, onChanged, onDelete, onRename, onClose, onSendBack, mainId, onNavigate, onParent, level = 0, openChild, startWith }: {
  devId: string; wsId: string; root?: string; base: string[]; threadId: string; installed: AgentInfo[]; sideToggle: ComponentChildren;
  onChanged: () => void; onDelete: (t: ThreadSummary) => void; onRename: (t: ThreadSummary) => Promise<void>;
  /** Shown as a side thread beside its conversation: Close instead of Back, and its answer can be passed back to the conversation it was opened from. */
  onClose?: () => void; onSendBack?: (text: string, direct: boolean, thread: ThreadSummary) => void;
  /** The conversation the columns sit beside, going to another thread of it (`parent`: opened from that one), and saying which one this belongs to. */
  mainId?: string; onNavigate?: (id: string, parent?: string) => void; onParent?: (parent: string) => void;
  /** How deep this side thread is (0: the conversation itself), and the thread open from it in the next column. */
  level?: number; openChild?: string;
  /** Text to put in the message box when it opens. */
  startWith?: Prefill;
}) {
  const { turns, meta, error, refresh } = useThread(devId, wsId, threadId);
  const choice = useAgentChoice(devId, installed, meta?.agent);
  const channel = isChannel({ ws: meta?.ws ?? wsId }); // no main agent, no workspace: only the conversation
  const openCards = (meta?.board ?? []).filter((c) => c.state !== "done").length;
  const info = installed.find((a) => a.id === meta?.agent), name = channel ? "Channel" : info?.name ?? meta?.agent ?? "";
  const running = !!meta?.running, moved = meta?.handedOver;
  const [sheet, setSheet] = useState<"" | "followup" | "handover" | "fork" | "usage" | "context" | "threads" | "alerts" | "channel" | "board" | "poll">(""), [pollStart, setPollStart] = useState("");
  const [prefill, setPrefill] = useState<Prefill | undefined>(startWith), [compacting, setCompacting] = useState(false);
  const model = useModelPicker(choice, installed, meta?.model);
  const at = useMemo(() => ({ devId, wsId, threadId, root }), [devId, wsId, threadId, root]);
  const git = useGitStatus(devId, channel ? "" : meta?.ws ?? wsId, `${turns.length}:${running}`);
  // wide screens: a file link in the conversation opens beside it (Ctrl/⌘-click still goes to the file viewer)
  const [peek, setPeek] = useState<{ path: string; line?: number } | null>(null);
  useEffect(() => setPeek(null), [threadId]);
  // side threads: open beside this conversation, a column each (columns.ts); on a phone the last one covers it. A new one starts from a reply
  // the open ones are part of the address (?side=<id>.<id>), so a reload, a shared link or Back keeps them in step
  const route = useRoute();
  const side = (onClose ? "" : pathText(parsePath(route.q.get("side"), threadId))) || null, path = useMemo(() => parsePath(side, threadId), [side, threadId]);
  const pathNow = useRef(path); pathNow.current = path;
  const setPath = (p: string[], inPlace = false) => { pathNow.current = p; if (p.length) openLayer("side", pathText(p), inPlace); else closeLayer("side"); };
  const wide = useWide(), shown = wide ? path : path.slice(-1);
  /** Go to a thread of this conversation; `parent`: the open one it was opened from. */
  const setSide = (id: string, parent?: string) => {
    if (onNavigate) { onNavigate(id, parent); return; }
    const had = pathNow.current, p = id === threadId ? (wide ? had : []) : !wide && had.includes(id) ? had.slice(0, had.indexOf(id) + 1) : opened(kept, threadId, had, id, parent);
    setPath(p); if (id !== threadId) setShow({ id });
  };
  const childId = onClose ? openChild : path[0], child = useMemo(() => childId && wide ? { id: childId, level: level + 1 } : null, [childId, level, wide]);
  const closeSide = (id: string) => setPath(closed(kept, threadId, pathNow.current, id));
  const [show, setShow] = useState<{ id: string } | null>(null); // the column to bring into view
  const cols = useRef<HTMLDivElement>(null), chat = useRef<HTMLDivElement>(null), [chatW, setChatW] = useState(0), [sideW, setSideW] = useState(loadWidths);
  useEffect(() => { if (path.length) keep(kept, threadId, path); }, [path]);
  useEffect(() => { // measured only while there are columns to lay out
    const el = chat.current;
    if (!el || !path.length || !wide) return;
    const ro = new ResizeObserver(() => setChatW(el.clientWidth));
    setChatW(el.clientWidth); ro.observe(el);
    return () => ro.disconnect();
  }, [!!path.length, wide]);
  const fit = wide && chatW && path.length ? fitColumns(chatW, path.length, sideW[path.length]) : null;
  useEffect(() => {
    const box = cols.current, el = box?.children[path.indexOf(show?.id ?? path.at(-1) ?? "")] as HTMLElement | undefined;
    if (!box || !el || !wide) return;
    if (el.offsetLeft < box.scrollLeft || el.offsetLeft + el.offsetWidth > box.scrollLeft + box.clientWidth) box.scrollLeft = el.offsetLeft + Math.min(0, el.offsetWidth - box.clientWidth);
  }, [side, show, fit?.view]);
  // Coming back to a conversation reopens the side thread you were in (closing it is remembered too). Only while the address is this
  // conversation's: on the way to another one, this pane still sees the new address for a moment.
  const here = !onClose && (route.parts.includes(threadId) || route.q.get("t") === threadId);
  const [seeking] = useState(() => jumpPending(threadId)); // opened to show one of its own replies: nothing on top of it
  const settled = useRef(false);
  useEffect(() => {
    if (!here) return;
    if (!settled.current) {
      settled.current = true;
      const was = side || seeking ? [] : parsePath(lastOpenSide(threadId), threadId);
      if (was.length) { setPath(was, true); return; }
      if (!side) return;
    }
    rememberOpenSide(threadId, side);
  }, [here, side]);
  const gone = !!onClose && /unknown thread/.test(error);
  useEffect(() => { if (gone) onClose!(); }, [gone]); // the side thread was deleted meanwhile: just the conversation
  const above = onNavigate && meta?.branch && meta.branch.parent !== mainId ? meta.branch.parent : null; // the side thread this one was opened in
  useEffect(() => { if (meta?.branch) onParent?.(meta.branch.parent); }, [meta?.branch?.parent]);
  // go to any conversation of the tree (and one reply of it)
  const visit = (id: string, reply?: number) => {
    setSheet("");
    if (reply) jumpTo(id, reply);
    if (!onNavigate && meta?.branch) { if (id !== threadId) { if (toWorkspace) go(["c", devId, wsId, id]); else go(base, { t: id }); } return; } // a side thread opened as a page of its own
    setSide(id);
  };
  useEffect(() => { if (startWith) setPrefill(startWith); }, [startWith?.n]);
  const [startSide, setStartSide] = useState<{ thread: string; prefill: Prefill } | null>(null); // words for a side thread's message box, once
  useEffect(() => { if (startSide && shown.includes(startSide.thread)) setStartSide(null); }, [startSide, side, wide]);
  const openThread = async (turn: Turn, open?: string, on?: "ask") => {
    open ??= meta?.threads?.find((k) => k.turn === turn.id && k.on === on)?.id;
    if (open) { setPeek(null); setSide(open, threadId); return; }
    try { const t = await rpc<ThreadSummary>(devId, "chat.branch", { thread: threadId, turn: turn.id, ...(on ? { on } : {}) }); setPeek(null); setSide(t.id, threadId); void refresh(); }
    catch (e) { toast(/invalid request|unknown method/i.test((e as Error).message) ? "Update this device's daemon to open side threads" : (e as Error).message, true); }
  };
  // Esc closes the last side thread, unless something inside it (a field, a menu, a sheet) takes it first
  useEffect(() => {
    if (!side) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector(".sheet, [role=dialog], [role=menu]")) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("input, textarea, select, [contenteditable=true]")) return;
      const last = pathNow.current.at(-1);
      if (last) closeSide(last);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [side]);
  // one reply of a side thread, for the conversation it was opened from (only when the person passes it on): what was asked in the thread, the answer,
  // and where the rest of the thread is if the main agent needs more
  const sendReply = (t: Turn, direct: boolean) => {
    if (!onSendBack || !meta) return;
    const answer = t.blocks.filter((b) => b.k === "text").map((b) => (b as { text: string }).text).join("\n\n").trim();
    if (!answer) { toast("This reply has no text to send", true); return; }
    const clip = (v: string, n: number) => v.length > n ? v.slice(0, n) + "…" : v;
    const quote = (v: string) => v.split("\n").map((l) => "> " + l).join("\n");
    const n = turns.indexOf(t) + 1;
    onSendBack([
      `From the side thread on reply ${meta.branch?.n ?? "?"} (its reply ${n}; the whole thread is conversation ${meta.id}, read it with chat.read only if you need more):`,
      `Asked there:\n${quote(clip(t.prompt.trim(), 600))}`,
      `Answer:\n${quote(clip(answer, 3000))}`,
    ].join("\n\n"), direct, meta);
  };
  const peekClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null, to = a && !onClose ? linkedChat(a.href) : undefined;
    if (a && to?.dev === devId) { // a thread of this conversation opens beside it, any other one in its place
      e.preventDefault();
      if (to.id === threadId) { visit(threadId); return; }
      const from = location.hash;
      void rpc<ThreadTree>(devId, "chat.tree", { thread: threadId }).then((x) => x.nodes.some((n) => n.id === to.id), () => false)
        .then((ours) => { if (location.hash !== from) return; if (ours) { setPeek(null); visit(to.id); } else location.href = a.href; });
      return;
    }
    if (!matchMedia("(min-width: 1200px)").matches) return;
    const t = a && peekTarget(a as HTMLAnchorElement, at);
    if (t) { e.preventDefault(); setPeek(t); }
  };
  useFocusView();
  // From the global Chats page (no workspace around it) the conversation's own workspace, files and git are one tap away
  const toWorkspace = base.length === 0;
  const wsBase = ["d", devId, "w", wsId];
  useSeenThread(devId, threadId); // its questions and notifications are on screen here: they leave the unread inbox

  const was = useRef(running);
  useEffect(() => { if (meta) onChanged(); }, [!!meta?.waiting]); // the list says who is waiting for you
  const alerts = useAlerts(), rule = alerts?.chats[mainId ?? threadId];
  const tellDone = () => {
    const t = turns.findLast((x) => x.state !== "running"), said = t?.blocks.findLast((b) => b.k === "text");
    // the device itself announces longer replies and failures
    if (!meta || !t || !said || t.quiet || t.state !== "done" || t.endedAt - t.startedAt >= 30_000 || rule || inQuiet(alerts?.quiet)) return;
    const who = t.guest && t.persona ? t.persona.name : name, main = mainId ?? threadId;
    const n = { ws: wsId, thread: main, ...(main !== threadId ? { side: threadId } : {}), turn: t.id, kind: "reply" as const, level: "success" as const, title: `${who} replied`, body: (said as { text: string }).text, chat: meta.title.replace(/^↳\s*/, "") };
    notifyAgentDone({ ...alertText(n), tag: "doroko-chat-" + main, hash: noticeHref({ ...n, dev: devId }) });
  };
  useEffect(() => {
    if (was.current === running) return;
    const finished = was.current && !running;
    was.current = running; onChanged(); // keep the list in step
    if (finished && !meta?.limitWait && document.hidden) { markTitle(); tellDone(); } // a reply finished while you were elsewhere
  }, [running]);

  const people = usePeople(devId, !!meta?.agents && !meta.agentsOut);
  const post = async (o: Outgoing, queue = false) => {
    if (!meta) return false;
    const who = taggedIn(o.text, people, new Set(o.mentions));
    const t = await sendMessage(devId, wsId, o, { agent: meta.agent, thread: threadId, ...(channel ? {} : choice.options), participate: !meta.mentor, ...(queue && !channel ? { queue } : {}), ...(who.ids.length ? { tag: who.ids, only: who.only } : {}) });
    if (!t) return false;
    void refresh(); onChanged();
    return true;
  };
  const [savingContinue, setSavingContinue] = useState(false);
  const toggleContinue = async (enabled: boolean) => {
    setSavingContinue(true);
    try {
      await rpc(devId, "chat.autoContinue", { thread: threadId, enabled });
      onChanged();
    } catch (e) { toast((e as Error).message, true); }
    finally { await refresh(); setSavingContinue(false); }
  };
  const queued = meta?.queued ?? [];
  const sendNow = async (id: string) => {
    try { await rpc(devId, "chat.queue.send", { thread: threadId, id }); void refresh(); onChanged(); } catch (e) { toast((e as Error).message, true); void refresh(); }
  };
  const unqueue = async (id: string, text: string) => {
    try { await rpc(devId, "chat.queue.remove", { thread: threadId, id }); setPrefill({ text, n: Date.now(), append: true }); void refresh(); } catch (e) { toast((e as Error).message, true); void refresh(); }
  };
  const queueCall = async (method: "chat.queue.edit" | "chat.queue.move", p: Record<string, unknown>) => {
    try { await rpc(devId, method, { thread: threadId, ...p }); }
    catch (e) { const m = (e as Error).message; toast(/invalid request|unknown method/i.test(m) ? "Update this device's daemon to edit or reorder queued messages" : m, true); }
    void refresh();
  };
  const stop = async () => { try { await rpc(devId, "chat.stop", { thread: threadId }); void refresh(); } catch (e) { toast((e as Error).message, true); } };
  const retry = (turn: Turn) => void post({ text: turn.prompt, images: [], mentions: turn.mentions ?? [] });
  const compact = async () => {
    if (compacting) return;
    setCompacting(true);
    try { await rpc(devId, "chat.compact", { thread: threadId }); toast("Conversation compacted"); void refresh(); onChanged(); }
    catch (e) { toast(/invalid request/.test((e as Error).message) ? "Update this device's daemon to compact conversations" : (e as Error).message, true); }
    setCompacting(false);
  };
  const mentorItem: MenuItem | false = !!meta && !channel && !meta.mentor && !moved && !running && !meta.limitWait && !queued.length && !meta.resolved && {
    icon: "mentor", label: "Enable Mentor Mode", hint: "Permanent", onClick: async () => {
      if (!confirm("Enable Mentor Mode permanently for this thread? The agent makes sure you know what you want, and decides when to guide you and when to do the work itself, with full access to files and commands. It shares one learner profile with the other Mentor Mode threads of this conversation. If the mentor stops you on something important, settle it before resolving.")) return;
      try {
        await rpc(devId, "chat.mentor", { thread: threadId, enabled: true });
        await refresh(); onChanged();
      } catch (e) { toast((e as Error).message, true); }
    },
  };
  const speaker = running ? undefined : turns.findLast((t) => t.guest && t.state === "running" && !t.held && !t.invited), typing = meta?.busyIn ? `Answering in “${meta.busyIn.title.replace(/^↳\s*/, "")}”…` : speaker?.persona ? `${speaker.persona.name} is working…` : turns.some((t) => t.participating && t.state === "running" && !t.guest && t.quiet && !t.blocks.length) ? "Reading…" : "Working…";
  const alertsItem: MenuItem = { icon: "bell", label: "Notifications", hint: rule === "mute" ? "muted" : rule === "needed" ? "only when needed" : undefined, onClick: () => setSheet("alerts") };
  const mentoring = meta?.mentor ? " mentoring" : "";
  const check = meta?.mentor ? openCheck(meta.learning, threadId)?.phase : undefined;
  // Resolving a side thread closes it and returns to its parent.
  const canResolve = !!meta && (!meta.mentorPending || !!moved || !!meta.resolved) && !running && !meta.limitWait && !queued.length && !meta.threads?.some((k) => k.running);
  const resolve = async () => {
    if (!meta) return;
    const to = !meta.resolved;
    if (!await setResolved(devId, meta, to)) return;
    void refresh(); onChanged();
    if (to) onClose?.();
  };
  const mentorChip = meta?.mentor && <MentorChip state={meta.learning} threadId={threadId} mainId={mainId} />;
  const mapButton = !!(meta?.family || meta?.notes) && <button type="button" class="ctx-btn map-btn" onClick={() => setSheet("threads")} title={meta.notes ? "Threads and shared notes" : "Threads: see them all, search, go to one"} aria-label={`Threads (${meta.family ?? 0})${meta.notes ? `, shared notes (${meta.notes})` : ""}`}>
    <Icon name="thread" size={16} />{!!meta.family && <span class="git-n">{meta.family}</span>}
  </button>;
  const resolveLabel = meta?.resolved ? "Reopen" : channel && !meta?.branch ? "Archive" : "Resolve", resolveIcon: IconName = meta?.resolved ? "undo" : "check";
  const resolveItem: MenuItem | false = canResolve && { icon: resolveIcon, label: resolveLabel, onClick: () => void resolve() };
  const resolveButton = canResolve && <IconButton icon={resolveIcon} label={meta?.resolved ? `Reopen (resolved${meta.resolved.auto ? " after a week without activity" : ""})` : "Resolve: put this away; you can reopen it"} onClick={() => void resolve()} />;
  const ctx = meta?.context, big = (ctx ?? 0) >= CONTEXT_WARN;
  const copyAll = async () => {
    try { await navigator.clipboard.writeText(conversationMarkdown(meta!.title, name, turns, toolSummary)); toast("Conversation copied"); } catch { toast("Could not copy", true); }
  };

  // "/name" in the message box: the conversation's actions without leaving the keyboard
  const lastReply = [...turns].reverse().find((t) => t.state !== "running" && !t.imported && t.via !== "persona" && t.via !== "call" && !t.guest);
  const commands: SlashCommand[] = (!meta || moved ? [] : [
    ...(channel ? [{ name: "stop", hint: "Stop everybody here, workers included, until you write again", icon: "stop" as IconName, run: () => void post({ text: "Stop all", images: [], mentions: [] }) }] : []),
    ...(meta.family || meta.notes ? [{ name: "threads", hint: "Every thread of this conversation: search, go to one", icon: "thread" as IconName, run: () => setSheet("threads") }] : []),
    ...(channel ? [{ name: "poll", hint: "Let everybody here vote on something", icon: "list" as IconName, run: (a: string) => { setPollStart(a); setSheet("poll"); } }] : []),
    { name: "context", hint: "Context, files and pins", icon: "outline", run: () => setSheet("context") },
    { name: "compact", hint: "Summarise the history to shrink the context", icon: "minimize", run: () => { if (running) toast("Wait for the reply to finish", true); else void compact(); } },
    { name: "fork", hint: "Copy this conversation, keep this one", icon: "branch", run: () => setSheet("fork") },
    { name: "handover", hint: "Move it to another agent or device", icon: "share", run: () => setSheet("handover") },
    { name: "schedule", hint: "Plan a follow-up", icon: "calendar", run: () => setSheet("followup") },
    { name: "model", hint: "Model for the next message", icon: "settings", run: () => model.item.onClick() },
    { name: "usage", hint: "Usage limits", icon: "list", run: () => setSheet("usage") },
    { name: "rename", hint: "Rename this conversation", icon: "pencil", arg: "<title>", run: (a) => {
      const title = a.trim().slice(0, 80);
      if (!title) { void onRename(meta).then(refresh); return; }
      rpc(devId, "chat.rename", { thread: threadId, title }).then(() => { void refresh(); onChanged(); }, (e) => toast((e as Error).message, true));
    } },
    ...(canResolve ? [{ name: "resolve", hint: meta.resolved ? "Reopen this conversation" : "Put this conversation away", icon: resolveIcon, run: () => void resolve() }] : []),
    { name: "copy", hint: "Copy the conversation as Markdown", icon: "copy", run: () => void copyAll() },
    { name: "undo", hint: "Undo the last reply's file changes", icon: "undo", run: () => {
      if (!lastReply?.snapshot || lastReply.undone) { toast(lastReply?.undone ? "The last reply was already undone" : "The last reply has nothing to undo", true); return; }
      if (!confirm("Undo the last reply? The files it changed go back to how they were when it started; files it created are removed.")) return;
      rpc<{ restored: string[]; removed: string[]; skipped: string[] }>(devId, "chat.undo", { thread: threadId, turn: lastReply.id })
        .then((r) => { toast(`Undone: ${r.restored.length + r.removed.length} put back${r.skipped.length ? `, ${r.skipped.length} left as they are` : ""}`); void refresh(); }, (e) => toast((e as Error).message, true));
    } },
    { name: "pin", hint: "Pin a file to every message", icon: "attach", arg: "<path>", run: (a) => {
      const p = a.replace(/^@/, "").trim();
      if (!p) { setSheet("context"); return; }
      rpc(devId, "chat.pins", { thread: threadId, pins: [...(meta.pins ?? []), p] }).then(() => { toast(`Pinned ${p}`); void refresh(); }, (e) => toast((e as Error).message, true));
    } },
  ] as SlashCommand[]).filter((c) => !channel || ["stop", "poll", "threads", "rename", "resolve", "copy"].includes(c.name));

  return (
    <div class={"chat" + (peek ? " peeking" : "")} ref={chat} onClickCapture={peekClick} style={fit ? { "--tp": `${fit.view}px` } : undefined}>
      {onClose ? <header class={"chat-head thread-head" + mentoring}>
        {above && !wide && <IconButton icon="chevron-left" label={`Back to “${meta!.branch!.title.replace(/^↳\s*/, "")}”`} onClick={onClose} />}
        <span class={"thread-head-mark " + levelClass(level)} role="img" aria-label={`Level ${level}`} title={level > 1 ? `${level} levels down` : "Opened from the conversation"}><NestMark level={level} /></span>
        <div class="chat-title">
          <b class="truncate" title={meta?.title}>{meta ? meta.title.replace(/^↳\s*/, "") || "Side thread" : "…"}</b>
          <span class="chat-sub truncate">{meta?.waiting ? <b class="warn-text">Needs your answer</b> : running || speaker ? <b class="live-text">{typing}</b> : meta?.branch ? <><button type="button" class="chat-origin" title="Go to the original message" onClick={() => visit(meta.branch!.parent, meta.branch!.n)}>{above ? `In “${meta.branch.title.replace(/^↳\s*/, "")}”` : "Side thread"} · {meta.branch.on === "ask" ? "message" : "reply"} {meta.branch.n}</button>{meta.resolved ? " · resolved" : ""}</> : "Side thread"}</span>
        </div>
        {mentorChip}
        {mapButton}
        {resolveButton}
        {meta && <Menu label="Thread options" title="Thread" items={[
          !channel && { icon: "outline", label: "Context", hint: meta.pins?.length ? `${meta.pins.length} pinned` : undefined, onClick: () => setSheet("context") },
          turns.length > 0 && { icon: "copy", label: "Copy as Markdown", onClick: () => void copyAll() },
          { icon: "pencil", label: "Rename", onClick: () => void onRename(meta).then(refresh) },
          mentorItem,
          alertsItem,
          resolveItem,
          { icon: "trash", label: "Delete thread", danger: true, onClick: () => onDelete(meta) },
        ]} />}
        <IconButton icon="x" label="Close the thread (Esc)" class="thread-close" onClick={() => { if (wide || !mainId) onClose(); else setSide(mainId); }} />
      </header> : <BarHeader class={"chat-head" + mentoring}>
        <IconButton icon="chevron-left" label="Back to conversations" class="chat-back" onClick={() => up(base)} />
        {sideToggle}
        {meta && (channel ? <ChannelMark /> : <AgentMark agent={meta.agent} name={name} />)}
        <div class="chat-title">
          <b class="truncate">{meta?.title ?? "…"}</b>
          <span class="chat-sub truncate">{compacting ? <b class="live-text">Compacting…</b> : meta?.waiting ? <b class="warn-text">Needs your answer</b> : running || speaker ? <b class="live-text">{typing}</b> : channel ? <>{meta?.resolved ? "Archived · " : ""}{meta?.topic || "Channel"}</> : <>{meta?.resolved ? "Resolved · " : ""}{name}{meta?.model ? ` · ${meta.model}${meta.effort ? ` · ${meta.effort}` : ""}` : ""}{ctx ? <span class={big ? "warn-text" : ""} title="Active context: what every next message re-reads. Compact the conversation to shrink it."> · {tokens(ctx)} context</span> : ""}</>}</span>
        </div>
        {!channel && <GitChip g={git} at={at} />}
        {mentorChip}
        {mapButton}
        {meta?.board && <button type="button" class="ctx-btn" onClick={() => setSheet("board")} aria-label={`Board, ${openCards} open`} title="Who does what in this channel">
          <Icon name="board" size={16} /><span>Board</span>{openCards > 0 && <span class="git-n">{openCards}</span>}
        </button>}
        {meta && !channel && <button type="button" class="ctx-btn" onClick={() => setSheet("context")} title="What this conversation is working with: context size, files, pins">
          <Icon name="outline" size={16} /><span class="desk-only">Context</span>{!!meta.pins?.length && <span class="git-n">{meta.pins.length}</span>}
        </button>}
        {meta && !channel && !moved && !running && turns.length > 0 && <IconButton icon="minimize" class={big ? "" : "desk-only"} label={compacting ? "Compacting…" : `Compact conversation${ctx ? ` (${tokens(ctx)} context)` : ""}`} disabled={compacting} onClick={() => void compact()} />}
        {meta && !channel && toWorkspace && <LocalMenu dev={devId} ws={meta.ws ?? wsId} />}
        {toWorkspace && !channel && <IconButton icon="folder-open" class="desk-only" label="Open this chat's workspace (files, git)" onClick={() => go([...wsBase, "files"])} />}
        {meta && !channel && !moved && <IconButton icon="calendar" class="desk-only" label="Schedule a follow-up" onClick={() => setSheet("followup")} />}
        {meta && !channel && !moved && turns.length > 0 && <IconButton icon="share" class="desk-only" label="Hand over to another agent" onClick={() => setSheet("handover")} />}
        {resolveButton}
        {meta && <Menu label={channel ? "Channel options" : "Conversation options"} title={channel ? "Channel" : "Conversation"} items={channel ? [
          { icon: "agent", label: "Topic and agents", onClick: () => setSheet("channel") },
          !meta.paused && { icon: "stop", label: "Stop everybody", hint: "workers too", onClick: () => void post({ text: "Stop all", images: [], mentions: [] }) },
          turns.length > 0 && { icon: "copy", label: "Copy as Markdown", onClick: () => void copyAll() },
          { icon: "pencil", label: "Rename", onClick: () => void onRename(meta).then(refresh) },
          alertsItem,
          resolveItem,
          { icon: "trash", label: "Delete channel", danger: true, onClick: () => onDelete(meta) },
        ] : [
          toWorkspace && { icon: "folder-open", label: "Open workspace", hint: "files", onClick: () => go([...wsBase, "files"]) },
          toWorkspace && { icon: "branch", label: "Open workspace · Git", onClick: () => go([...wsBase, "git"]) },
          toWorkspace && { icon: "message", label: "Open in the workspace's Agent tab", onClick: () => go([...wsBase, "agent", "chat"], { t: threadId, side: side ?? undefined }) },
          { icon: "outline", label: "Context", hint: meta.pins?.length ? `${meta.pins.length} pinned` : undefined, onClick: () => setSheet("context") },
          { icon: "list", label: "Usage limits", onClick: () => setSheet("usage") },
          !moved && { icon: "calendar", label: "Schedule a follow-up", onClick: () => setSheet("followup") },
          !moved && turns.length > 0 && { icon: "share", label: "Hand over to another agent", onClick: () => setSheet("handover") },
          turns.length > 0 && { icon: "branch", label: "Fork conversation", hint: "copy, keep this one", onClick: () => setSheet("fork") },
          !moved && !running && turns.length > 0 && { icon: "minimize", label: compacting ? "Compacting…" : "Compact conversation", hint: ctx ? `${tokens(ctx)} context` : undefined, onClick: () => void compact() },
          turns.length > 0 && { icon: "copy", label: "Copy as Markdown", onClick: () => void copyAll() },
          { icon: "pencil", label: "Rename", onClick: () => void onRename(meta).then(refresh) },
          mentorItem,
          alertsItem,
          resolveItem,
          { icon: "trash", label: "Delete conversation", danger: true, onClick: () => onDelete(meta) },
        ]} />}
      </BarHeader>}
      {/unknown thread/.test(error) ? <div class="pad"><Empty icon="message" title="This conversation is gone">It was deleted.</Empty></div> : <div class={"chat-body" + mentoring}>
        {meta && !moved && !meta.mentor && <ChatParticipants dev={devId} meta={meta} onChanged={() => { void refresh(); onChanged(); }} onInvite={channel && !meta.branch && !meta.agentsOut ? () => setSheet("channel") : undefined} />}
        {error && <div class="pad"><ErrorBox msg={error} retry={refresh} /></div>}
        {!meta && !error ? <div class="transcript-wrap"><Spinner /></div> : <OpenThread.Provider value={child}><Transcript key={threadId} turns={turns} at={at} who={{ name, agent: meta?.agent }} reading={meta?.reading} from={meta?.from} onRetry={moved || channel ? undefined : retry} onEdit={moved ? undefined : (text) => setPrefill({ text, n: Date.now() })}
          origin={meta?.branchOrigin} onOrigin={meta?.branch ? () => visit(meta.branch!.parent, meta.branch!.n) : undefined}
          onSendBack={onSendBack ? sendReply : undefined}
          threads={meta?.threads} onThread={(turn, open, on) => void openThread(turn, open, on)}
          onQuote={moved ? undefined : (text) => setPrefill({ text: quoted(text), n: Date.now(), append: true })} /></OpenThread.Provider>}
        {moved ? <HandedOverNotice to={moved} global={toWorkspace} /> : <Composer dev={devId} workspace={wsId} id={threadId} floating prefill={prefill} onSend={post} onStop={() => void stop()} onQueue={(o) => post(o, true)} running={running} disabled={!meta}
          notice={<>{meta?.paused && <Notice action={<Button sm onClick={() => void post({ text: "Go on.", images: [], mentions: [] })}>Resume</Button>}>Paused. Nobody starts anything here until you write again.</Notice>}{meta?.limitWait && !meta.resolved && <AutoContinue checked={!!meta.autoContinue} disabled={savingContinue} wait={meta.limitWait} onChange={toggleContinue} />}
            {queued.length > 0 && <QueueList items={queued} running={running} onSend={(id) => void sendNow(id)} onRemove={(id, text) => void unqueue(id, text)}
            onEdit={(id, prompt) => queueCall("chat.queue.edit", { id, prompt })} onMove={(id, to) => queueCall("chat.queue.move", { id, to })} />}</>}
          people={[...(people.length && meta && !meta.mentor && !channel ? [{ id: handleOf(name), label: name, hint: "the main agent of this chat", icon: "agent" as const }] : []), ...people.map((p) => ({ id: handleOf(p.name), label: p.name, hint: p.home ? `invite to this chat · on ${p.home.name}` : "not started: open Agents to start it", icon: "smile" as const }))]} suggestFiles={channel ? undefined : fileSuggester(devId, wsId)} allowImages={channel || info?.images !== false} placeholder={channel ? (meta?.branch ? "Reply in the thread…" : `Message #${meta?.title ?? "channel"}`) : meta?.waiting ? "Answer above, or queue a message…" : running ? (meta?.busyIn ? `Waits until “${meta.busyIn.title.replace(/^↳\s*/, "").slice(0, 40)}” is answered…` : meta?.mentor ? "Queued messages won’t count toward progress…" : "Queue a message…") : meta?.participants ? "Message the conversation…" : check === "explain" || check === "review" ? "Explain your reasoning…" : check === "practice" ? "Show your attempt and how you checked it…" : `Message ${name || "the agent"}…`}
          tools={channel ? undefined : <>{model.chip}<WorkspaceChip devId={devId} wsId={meta?.ws ?? wsId} />{meta && !meta.resolved && <ContinueButton checked={!!meta.autoContinue} disabled={savingContinue} onChange={toggleContinue} />}</>}
          more={channel ? [] : [model.item, ...(meta && !meta.resolved && !savingContinue ? [continueItem(!!meta.autoContinue, toggleContinue)] : [])]} commands={commands} />}
      </div>}
      {peek && <FilePeek at={at} path={peek.path} line={peek.line} onClose={() => setPeek(null)} />}
      {path.length > 0 && meta && <div class="thread-cols" ref={cols}>{shown.map((id) => {
        const i = path.indexOf(id), up = i ? path[i - 1]! : threadId;
        return <div class={"thread-panel " + levelClass(i + 1)} key={id} role="complementary" aria-label={path.length > 1 ? `Side thread ${i + 1} of ${path.length}` : "Side thread"} style={fit ? { width: `${fit.widths[i]}px` } : undefined}>
          {fit && <PanelResizer widths={fit.widths} i={i} room={chatW - MAIN_MIN} onWidths={(w, done) => { const next = { ...sideW, [path.length]: w }; setSideW(next); if (done) saveWidths(next); }} />}
          <ThreadPane devId={devId} wsId={meta.ws} root={root} base={base} threadId={id} level={i + 1} openChild={path[i + 1]} installed={installed} sideToggle={null}
            onChanged={() => { void refresh(); onChanged(); }} onRename={onRename} onClose={() => closeSide(id)}
            mainId={threadId} onNavigate={setSide} onParent={(parent) => { const p = placed(threadId, pathNow.current, id, parent); if (p !== pathNow.current) setPath(p, true); }}
            startWith={startSide?.thread === id ? startSide.prefill : undefined}
            onDelete={(t) => {
              if (!confirm(`Delete this side thread${t.threads?.length ? " and the threads inside it" : ""}? It is removed from the device and cannot be recovered.`)) return;
              rpc(devId, "chat.delete", { thread: t.id }).then(() => { closeSide(id); void refresh(); }, (e) => toast((e as Error).message, true));
            }}
            onSendBack={channel || moved && !i ? undefined : (text, direct, from) => { // a chat that was handed over takes no messages, only threads
              const to = from.branch?.parent ?? up;
              if (to !== threadId) { // opened inside another side thread: it goes there
                if (!direct) { setStartSide({ thread: to, prefill: { text: text + "\n\n", n: Date.now(), append: true } }); closeSide(id); return; }
                void sendMessage(devId, from.ws, { text, images: [], mentions: [] }, { agent: from.agent, thread: to, queue: true }).then((ok) => { if (ok) { toast("Sent to the thread above"); closeSide(id); } });
                return;
              }
              if (!direct) { setPrefill({ text: text + "\n\n", n: Date.now(), append: true }); closeSide(id); return; }
              void post({ text, images: [], mentions: [] }, true).then((ok) => { if (ok) { toast(running ? "Queued for the main conversation" : "Sent to the main conversation"); closeSide(id); } });
            }} />
        </div>;
      })}</div>}
      {model.sheet}
      {meta?.board && sheet === "board" && <BoardSheet dev={devId} meta={meta} onClose={() => setSheet("")} onChanged={() => void refresh()} />}
      {meta && sheet === "poll" && <PollSheet devId={devId} threadId={threadId} start={pollStart} onClose={() => setSheet("")} onDone={() => { void refresh(); onChanged(); }} />}
      {meta && sheet === "channel" && <ChannelSheet dev={devId} meta={meta} onClose={() => setSheet("")} onChanged={() => { void refresh(); onChanged(); }} />}
      {meta && sheet === "context" && <ContextSheet meta={meta} turns={turns} at={at} git={git} warn={CONTEXT_WARN} onCompact={!moved && !running && turns.length > 0 ? () => { setSheet(""); void compact(); } : undefined} onClose={() => setSheet("")} onChanged={() => void refresh()} />}
      {sheet === "alerts" && <ChatAlerts chat={mainId ?? threadId} onClose={() => setSheet("")} />}
      {meta && sheet === "threads" && <ThreadMap devId={devId} threadId={threadId} current={path.at(-1) ?? threadId} onPick={visit} onClose={() => setSheet("")} onChanged={() => { void refresh(); onChanged(); }} />}
      {meta && sheet === "usage" && <UsageSheet key={`${devId}:${meta.agent}`} devId={devId} agent={meta.agent} name={name} onClose={() => setSheet("")} />}
      {meta && sheet === "followup" && <FollowUpSheet devId={devId} wsId={wsId} meta={meta} onClose={() => setSheet("")} />}
      {meta && (sheet === "handover" || sheet === "fork") && <HandoverSheet global={toWorkspace} devId={devId} wsId={wsId} meta={meta} mode={sheet === "fork" ? "fork" : "move"} onClose={() => setSheet("")} onDone={() => { void refresh(); onChanged(); }} />}
    </div>
  );
}

/**
 * Messages waiting for the running reply, oldest first. Each can be edited in place, moved (arrows, or drag on a desktop), sent now
 * (interrupting the agent) or removed (its text goes back in the box). Moves show at once and are confirmed by the device.
 */
function QueueList({ items, running, onSend, onRemove, onEdit, onMove }: {
  items: QueuedView[]; running: boolean; onSend: (id: string) => void; onRemove: (id: string, text: string) => void;
  onEdit: (id: string, prompt: string) => Promise<void>; onMove: (id: string, to: number) => Promise<void>;
}) {
  const [order, setOrder] = useState<QueuedView[]>(items);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  // Dragging by the handle (mouse, pen or touch): the row follows the pointer, the others slide aside to show where it will land.
  const list = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<{ id: string; from: number; over: number; dy: number; h: number } | null>(null);
  const grab = useRef<{ y: number; mids: number[]; pointer: number } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { const el = box.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, [editing?.id]);
  const sig = items.map((q) => q.id + ":" + q.prompt).join("|");
  useEffect(() => setOrder(items), [sig]);
  const move = (id: string, to: number) => {
    const from = order.findIndex((q) => q.id === id);
    if (from < 0 || to < 0 || to >= order.length || to === from) return;
    const next = [...order]; const [q] = next.splice(from, 1); next.splice(to, 0, q!);
    setOrder(next); void onMove(id, to);
  };
  const startDrag = (e: PointerEvent, id: string, from: number) => {
    if (order.length < 2 || (e.pointerType === "mouse" && e.button !== 0)) return;
    const rows = [...(list.current?.querySelectorAll<HTMLElement>(":scope > .queue-item") ?? [])];
    const rect = rows[from]?.getBoundingClientRect();
    if (!rect) return;
    e.preventDefault();
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
    const gap = rows.length > 1 ? Math.max(0, rows[1]!.getBoundingClientRect().top - rows[0]!.getBoundingClientRect().bottom) : 0;
    grab.current = { y: e.clientY, mids: rows.map((r) => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; }), pointer: e.pointerId };
    setDrag({ id, from, over: from, dy: 0, h: rect.height + gap });
  };
  const moveDrag = (e: PointerEvent) => {
    const g = grab.current;
    if (!drag || !g || e.pointerId !== g.pointer) return;
    const dy = e.clientY - g.y, centre = g.mids[drag.from]! + dy;
    const over = g.mids.filter((m, i) => i !== drag.from && m < centre).length;
    setDrag({ ...drag, dy, over });
  };
  const endDrag = (e: PointerEvent) => {
    const g = grab.current;
    if (!drag || !g || e.pointerId !== g.pointer) return;
    grab.current = null;
    setDrag(null);
    if (e.type === "pointerup" && drag.over !== drag.from) move(drag.id, drag.over);
  };
  /** How far a row moves while another is dragged: the dragged one follows the pointer, the ones it passed make room. */
  const shift = (i: number) => {
    if (!drag) return 0;
    if (i === drag.from) return drag.dy;
    if (drag.from < drag.over && i > drag.from && i <= drag.over) return -drag.h;
    if (drag.from > drag.over && i >= drag.over && i < drag.from) return drag.h;
    return 0;
  };
  /** Where a row will be once the drag ends (its number updates while dragging). */
  const pos = (i: number) => !drag ? i : i === drag.from ? drag.over : i + Math.sign(shift(i));
  const save = () => {
    if (!editing) return;
    const text = editing.text.trim(), was = order.find((q) => q.id === editing.id);
    setEditing(null);
    if (!text || !was || text === was.prompt) return;
    setOrder(order.map((q) => q.id === was.id ? { ...q, prompt: text } : q));
    void onEdit(was.id, text);
  };
  return (
    <ul class={"queue-list" + (drag ? " sorting" : "")} aria-label="Queued messages" ref={list}>
      {order.map((q, i) => editing?.id === q.id ? (
        <li class="queue-item queue-editing" key={q.id}>
          <textarea class="queue-edit" rows={Math.min(6, Math.max(2, editing.text.split("\n").length))} maxLength={8000} value={editing.text} aria-label="Edit queued message" ref={box}
            onInput={(e) => setEditing({ id: q.id, text: e.currentTarget.value })}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(null); } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); save(); } }} />
          <div class="queue-edit-actions"><span class="faint xs desk-only">Enter to save · Esc to cancel</span>
            <Button sm ghost onClick={() => setEditing(null)}>Cancel</Button><Button sm primary disabled={!editing.text.trim()} onClick={save}>Save</Button></div>
        </li>
      ) : (
        <li class={"queue-item" + (drag?.id === q.id ? " dragging" : "")} key={q.id} style={drag ? { transform: `translateY(${shift(i)}px)` } : undefined}>
          {order.length > 1 && <button type="button" class="queue-grip" aria-label={`Drag to reorder (position ${i + 1} of ${order.length}; arrow keys move it)`} title="Drag to reorder"
            onPointerDown={(e) => startDrag(e, q.id, i)} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}
            onKeyDown={(e) => { const to = e.key === "ArrowUp" ? i - 1 : e.key === "ArrowDown" ? i + 1 : -1; if (to >= 0 && to < order.length) { e.preventDefault(); move(q.id, to); } }}>
            <Icon name="grip" size={16} />
          </button>}
          <span class="queue-n faint xs">{pos(i) === 0 ? "Next" : `#${pos(i) + 1}`}</span>
          <button type="button" class="queue-text truncate" title="Edit this message" onClick={() => setEditing({ id: q.id, text: q.prompt })}>{q.images > 0 && <Icon name="attach" size={13} />}{q.prompt}</button>
          <IconButton icon="pencil" class="desk-only" label="Edit this message" onClick={() => setEditing({ id: q.id, text: q.prompt })} />
          <button type="button" class="btn btn-ghost btn-sm queue-send" onClick={() => onSend(q.id)} title={running ? "Stop the current reply and send this message now" : "Send this message now"}>Send now</button>
          <IconButton icon="x" label="Remove from the queue (back to the message box)" onClick={() => onRemove(q.id, q.prompt)} />
        </li>
      ))}
    </ul>
  );
}

/** Shown when the device owner has not enabled agent sessions: it can only be switched on from the device itself. */
function DisabledNotice() {
  return (
    <Notice tone="warn">
      Agent sessions are switched off on this device. Run <span class="mono">doroko agents on</span> in a terminal on the device to enable them
      (and <span class="mono">doroko agents off</span> to turn them off again). This can only be changed from the device itself.
    </Notice>
  );
}

const STARTERS: [IconName, string, string, string][] = [
  ["folder", "Explain this project", "Get a tour of the code and where to start.", "Explain what this project does, how it is organised and where to start reading."],
  ["changes", "Review my changes", "Check the diff for bugs and risks.", "Review my uncommitted changes. Point out bugs, risky parts and anything left unfinished."],
  ["search", "Find a bug", "Trace a real issue before changing code.", "Look for a real bug in this project. Show me where it is and how it happens before you change anything."],
  ["check", "Get tests passing", "Find failures and fix what caused them.", "Run the tests, find out why any fail, and fix the causes."],
];

const MENTOR_STARTERS: typeof STARTERS = [
  ["folder", "Trace the code", "Follow one input through this project.", "Help me trace one input through this project. Ask me to predict each step."],
  ["changes", "Defend my design", "Find assumptions in my changes.", "Review my changes and challenge a design decision I need to justify."],
  ["search", "Debug together", "Build and check a hypothesis.", "Guide me through diagnosing a bug. Help me decide what evidence would prove the cause."],
  ["check", "Design a test", "Identify a case that could fail.", "Help me design a test for an important edge case in this project."],
];

/** A new conversation: who to ask, a few ways to begin, and the message box. */
export function NewChat({ devId, wsId, wsName, base, installed, choice, head, onSent, open }: {
  devId: string; wsId: string; wsName?: string; base: string[]; installed: AgentInfo[]; choice: AgentChoice; head: ComponentChildren; onSent: () => void;
  /** Where to go once the first message is sent (default: the conversation in the workspace's Agent tab). */
  open?: (t: ThreadSummary) => void;
}) {
  const [prefill, setPrefill] = useState<Prefill>();
  const [usageOpen, setUsageOpen] = useState(false);
  const [defaultMentor] = useMentorDefault();
  const [mentor, setMentor] = useState(defaultMentor);
  const [autoContinue, setAutoContinue] = useState(false);
  const model = useModelPicker(choice, installed);
  const agent = installed.find((a) => a.id === choice.sel);
  const usage: MenuItem = { icon: "list", label: "Usage limits", onClick: () => setUsageOpen(true) };
  const off = installed.every((a) => a.enabled === false);
  const send = async (o: Outgoing) => {
    const t = await sendMessage(devId, wsId, o, { agent: choice.sel, ...choice.options, autoContinue, mentor, participate: !mentor });
    if (!t) return false;
    onSent(); if (open) open(t); else go(base, { t: t.id });
    return true;
  };
  return (
    <div class={"chat newchat" + (mentor ? " mentoring" : "")}>
      {head}
      <div class="newchat-body">
        <div class="newchat-intro">
          <span class={"newchat-kicker" + (mentor ? " mentoring" : "")}><Icon name={mentor ? "mentor" : "message"} size={14} /> {mentor ? "Mentor Mode" : "Start a conversation"}</span>
          <h2>{mentor ? "What do you want to learn or build" : "What should we work on"}{wsName ? <> in <span class="newchat-ws">{wsName}</span></> : ""}?</h2>
          <p>{mentor ? "Your mentor will challenge your reasoning, do work with you once the goal is clear, and keep a profile of what you know." : "Choose a starting point or describe what you need in your own words."}</p>
        </div>
        {off ? <DisabledNotice /> : <>
          {installed.length > 1 && <section class="newchat-section">
            <span class="newchat-label">Choose an agent</span>
            <div class="agent-tiles" role="group" aria-label="Agent">{installed.map((a) => (
              <button type="button" key={a.id} class="agent-tile" aria-pressed={choice.sel === a.id} onClick={() => choice.setAgent(a.id)}>
                <AgentMark agent={a.id} name={a.name} /><span class="agent-tile-name truncate">{a.name}</span>
                {choice.sel === a.id && <Icon name="check" size={15} class="agent-tile-check" />}
              </button>
            ))}</div>
          </section>}
          <section class="newchat-section">
            <span class="newchat-label">{mentor ? "Start with a question" : "Or start with a task"}</span>
            <div class="starters">{(mentor ? MENTOR_STARTERS : STARTERS).map(([icon, label, detail, text]) => (
              <button type="button" class="starter" key={label} onClick={() => setPrefill({ text, n: Date.now() })}>
                <span class="starter-icon"><Icon name={icon} size={17} /></span>
                <span class="starter-copy"><b>{label}</b><span>{detail}</span></span>
                <Icon name="arrow-right" size={15} class="starter-arrow" />
              </button>
            ))}</div>
          </section>
        </>}
      </div>
      <Composer dev={devId} workspace={wsId} id={`new-${wsId}`} floating prefill={prefill} disabled={off} onSend={send} suggestFiles={fileSuggester(devId, wsId)} allowImages={agent?.images !== false}
        placeholder={`Ask ${agent?.name ?? "an agent"}…`} tools={<>{model.chip}<WorkspaceChip devId={devId} wsId={wsId} />{agent && <IconButton class="composer-extra" icon={usage.icon} label={usage.label} onClick={usage.onClick} />}{!off && <ContinueButton checked={autoContinue} onChange={setAutoContinue} />}</>}
        more={[model.item, ...(agent ? [usage] : []), ...(off ? [] : [continueItem(autoContinue, setAutoContinue)])]}
        notice={!off && <>
          <label class="mentor-choice"><input type="checkbox" checked={mentor} onChange={e => setMentor(e.currentTarget.checked)} />
            <strong>Mentor Mode</strong>{mentor && <span>Locks after the first message</span>}
          </label>
        </>}
        foot={mentor ? "Your mentor guides you, or does the work once the goal is clear. It can edit files and run commands here." : "The agent can edit files and run commands here with full access."} />
      {model.sheet}
      {agent && usageOpen && <UsageSheet key={`${devId}:${agent.id}`} devId={devId} agent={agent.id} name={agent.name} onClose={() => setUsageOpen(false)} />}
    </div>
  );
}

/** What was open under each thread, while this page lives. */
const kept: Kept = new Map();
const WIDTHS_KEY = "doroko.sideThreadWidths";
/** The widths the person set, by how many columns there are. */
type Widths = Record<number, number[]>;
function loadWidths(): Widths {
  try {
    const v = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? "null"), one = Number(localStorage.getItem("doroko.sideThreadWidth")); // the key from when there was one panel
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, w]) => Array.isArray(w) && w.every((x) => Number.isFinite(x)))) as Widths;
    return one ? { 1: [one] } : {};
  } catch { return {}; }
}
const saveWidths = (w: Widths) => { try { localStorage.setItem(WIDTHS_KEY, JSON.stringify(w)); } catch { /* private mode */ } };
/** Room for columns beside the conversation (the same width as in styles/chat.css). */
function useWide(): boolean {
  const [q] = useState(() => matchMedia("(min-width: 1100px)")), [wide, setWide] = useState(q.matches);
  useEffect(() => { const on = () => setWide(q.matches); on(); q.addEventListener("change", on); return () => q.removeEventListener("change", on); }, []);
  return wide;
}

/** The left border of a side thread's column: drag it (or use the arrow keys) to resize; double-click puts all of them back. */
function PanelResizer({ widths, i, room, onWidths }: { widths: number[]; i: number; room: number; onWidths: (w: number[], done: boolean) => void }) {
  const [drag, setDrag] = useState(false), now = useRef(onWidths); now.current = onWidths;
  const down = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement, from = e.clientX, start = widths;
    el.setPointerCapture(e.pointerId); setDrag(true);
    let w = start;
    const move = (m: PointerEvent) => { w = dragged(start, i, from - m.clientX, room); now.current(w, false); };
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); setDrag(false); if (w !== start) now.current(w, true); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault(); onWidths(dragged(widths, i, e.key === "ArrowLeft" ? 32 : -32, room), true);
  };
  return <div class={"thread-resize" + (drag ? " dragging" : "")} role="separator" aria-orientation="vertical" aria-label="Resize the side thread" tabIndex={0}
    title="Drag to resize · double-click to reset" onPointerDown={down} onKeyDown={key} onDblClick={() => onWidths([], true)} />;
}
