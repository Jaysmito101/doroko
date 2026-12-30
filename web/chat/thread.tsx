import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { unprompted, type BranchOrigin, type BranchView, type HandoverFrom, type ThreadPoll, type ThreadSummary, type Turn } from "../../shared/agentchat.ts";
import type { DeskPlace } from "../../shared/desk.ts";
import { rpc, toast } from "../api.ts";
import { type CachedThread, readCachedThread, removeCachedThread, writeCachedThread } from "../chats-cache.ts";
import { dayKey, dayLabel } from "../calendar/model.ts";
import { tick, useDrag } from "../gestures.ts";
import { Icon } from "../icons.tsx";
import { IconButton } from "../ui.tsx";
import { liveActive, useLiveEvents, useWatch } from "../live.ts";
import { type Outgoing } from "./composer.tsx";
import { uploadFile, uploadImage } from "./images.ts";
import { AssistantMessage, ThreadOpeningMessage, type Place, type Speaker, UserMessage } from "./message.tsx";
import { DeskContext } from "../agents.tsx";
import { ReadingNow } from "../persona.tsx";
import { markSeen, seenAt } from "../unread.ts";
import type { PersonaRef } from "../../shared/persona.ts";

/** Upload attached images, then start (or continue) a turn. Returns the thread summary, or null if it failed (already reported). */
export async function sendMessage(devId: string, wsId: string, o: Outgoing, a: { agent: string; thread?: string; model?: string; effort?: string; steer?: boolean; queue?: boolean; autoContinue?: boolean; mentor?: boolean; participate?: boolean; tag?: string[]; only?: boolean }): Promise<ThreadSummary | null> {
  try {
    const ids: string[] = [], files: string[] = [], all = o.images.reduce((n, x) => n + x.blob.size, 0);
    let sent = 0;
    const add = (n: number) => { sent += n; o.onProgress?.(all ? sent / all : 1); };
    for (const x of o.images) {
      if (x.url) { ids.push(await uploadImage(devId, x.blob)); add(x.blob.size); }
      else files.push(await uploadFile(devId, x.blob, x.name, add));
    }
    return await rpc<ThreadSummary>(devId, "chat.send", {
      ws: wsId, agent: a.agent, prompt: o.text, ...(a.mentor ? { mentor: true } : {}), ...(a.autoContinue ? { autoContinue: true } : {}), ...(a.thread ? { thread: a.thread } : {}), ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}),
      ...(a.participate && !a.mentor ? { participate: true } : {}),
      ...(ids.length ? { images: ids } : {}), ...(files.length ? { files } : {}), ...(o.mentions.length ? { mentions: o.mentions } : {}), ...(a.steer ? { steer: true } : {}), ...(a.queue ? { queue: true } : {}), ...(a.tag?.length ? { tag: a.tag, ...(a.only ? { only: true } : {}) } : {}),
    });
  } catch (e) {
    const m = (e as Error).message;
    toast((a.steer || a.queue) && /still answering|invalid request/.test(m) ? `This device's daemon cannot ${a.queue ? "queue messages" : "steer"} yet: update it, or stop the agent and send again` : m, true);
    return null;
  }
}

/** Resolve a conversation (put it away) or reopen it. False if it failed (already reported). */
export async function setResolved(devId: string, t: ThreadSummary, resolved: boolean): Promise<boolean> {
  try {
    await rpc(devId, "chat.resolve", { thread: t.id, resolved });
    toast(resolved ? "Resolved. It stays under Resolved; a new message reopens it" : "Reopened");
    return true;
  } catch (e) {
    const m = (e as Error).message;
    toast(/invalid request|unknown method/i.test(m) ? "Update this device's daemon to resolve conversations" : m, true);
    return false;
  }
}

/**
 * Conversations already seen: in memory for this tab, and encrypted in IndexedDB (web/chats-cache.ts) across reloads. Opening one shows it
 * at once; the device then sends only the turns that changed since the cached revision.
 */
const seen = new Map<string, CachedThread>();
const SEEN_MAX = 30; // in memory; the browser cache keeps more
const seenKey = (devId: string, threadId: string) => `${devId}:${threadId}`;
function remember(devId: string, c: CachedThread) {
  const k = seenKey(devId, c.meta.id);
  seen.delete(k); seen.set(k, c); // newest last
  while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value!);
}
const reading = new Map<string, Promise<CachedThread | null>>();
function readSaved(devId: string, threadId: string): Promise<CachedThread | null> {
  const k = seenKey(devId, threadId);
  let p = reading.get(k);
  if (!p) {
    reading.set(k, p = readCachedThread(devId, threadId));
    void p.then((c) => { if (reading.get(k) !== p) return; reading.delete(k); if (c && !seen.has(k)) remember(devId, c); }, () => { if (reading.get(k) === p) reading.delete(k); });
  }
  return p;
}
/** About to be opened (a finger landed on it in the list): its saved copy is read and decrypted by the time the tap is one. */
export function warmThread(devId: string, threadId: string) { if (!seen.has(seenKey(devId, threadId))) void readSaved(devId, threadId).catch(() => {}); }
/** A deleted conversation leaves both caches. */
export function forgetConversation(devId: string, threadId: string) { reading.delete(seenKey(devId, threadId)); seen.delete(seenKey(devId, threadId)); void removeCachedThread(devId, threadId); }
/** Sign-out: drop this tab's copies (the browser cache is cleared separately). */
export function forgetConversations() { reading.clear(); seen.clear(); }

const shownAt = (turn: Turn) => turn.postedAt ?? turn.startedAt;
const byStart = (a: Turn, b: Turn) => shownAt(a) - shownAt(b);

/**
 * What an open conversation last heard from its device, for lists that show the same conversation: the list asks every device now and
 * then (and falls back to a saved copy when one does not answer), the open view asks this one device every few seconds, so its word is
 * newer. Only recent answers count: once the view closes, the list is the source again.
 */
const fresh = new Map<string, { meta: ThreadSummary; at: number }>();
const freshSubs = new Set<() => void>();
const FRESH_MS = 20_000;
export function useFreshThreads() {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); freshSubs.add(f); return () => { freshSubs.delete(f); }; }, []);
  return (devId: string, threadId: string): ThreadSummary | undefined => {
    const f = fresh.get(seenKey(devId, threadId));
    return f && Date.now() - f.at < FRESH_MS ? f.meta : undefined;
  };
}

/** Follows one thread: shows the cached copy, then refetches only what changed, whenever the device says it did (live) or on a timer if the live connection is down. */
export function useThread(devId: string, wsId: string, threadId: string) {
  useWatch(devId, wsId); // Thread views outside a workspace page still need the device's chat change hints.
  const [turns, setTurns] = useState<Turn[]>([]);
  const [meta, setMeta] = useState<ThreadSummary | null>(null);
  const [error, setError] = useState("");
  const rev = useRef(0), boot = useRef<string | undefined>(undefined);
  const cur = useRef<Turn[]>([]); // the turns shown, for merging and caching outside a render
  const learning = useRef<ThreadSummary["learning"]>(undefined);
  const busy = useRef(false), again = useRef(false);
  const alive = useRef(true);
  const last = useRef(0); // when we last asked
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = (list: Turn[]) => { cur.current = list; setTurns(list); };
  const persist = (c: CachedThread) => { // to disk at most every 1.5 s while a reply streams
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void writeCachedThread(devId, c), 1500);
  };

  const poll = async () => {
    if (busy.current) { again.current = true; return; }
    busy.current = true; last.current = Date.now();
    try {
      do {
        again.current = false;
        const from = rev.current;
        const r = await rpc<ThreadPoll>(devId, "chat.thread", { thread: threadId, rev: from });
        if (!alive.current) return;
        const m = new Map((from ? cur.current : []).map((t) => [t.id, t]));
        for (const t of r.turns) m.set(t.id, t);
        // the cached copy does not match the device (an older revision there, or turns that differ): load it all again
        // or the daemon restarted since (its revisions started over from what it had saved)
        if (from && (r.rev < from || m.size !== r.total || (r.boot && boot.current && r.boot !== boot.current))) { rev.current = 0; again.current = true; continue; }
        const metaChanged = r.rev !== from;
        // the learner profile is only sent when it changed
        if (!r.thread.mentor) learning.current = undefined;
        else if (r.thread.learning) learning.current = r.thread.learning;
        else r.thread.learning = learning.current;
        rev.current = r.rev; boot.current = r.boot; setMeta(r.thread); setError("");
        fresh.set(seenKey(devId, r.thread.id), { meta: r.thread, at: Date.now() }); for (const f of freshSubs) f();
        if (r.turns.length || !from) show([...m.values()].sort(byStart));
        const c: CachedThread = { meta: r.thread, turns: cur.current, rev: r.rev, ...(r.boot ? { boot: r.boot } : {}) };
        remember(devId, c);
        if (metaChanged || !from) persist(c);
      } while (again.current && alive.current);
    } catch (e) {
      if (!alive.current) return;
      const msg = (e as Error).message;
      setError(msg);
      if (/unknown thread/.test(msg)) forgetConversation(devId, threadId); // deleted on the device
    }
    finally { busy.current = false; }
  };

  useEffect(() => {
    alive.current = true; rev.current = 0; boot.current = undefined; cur.current = []; learning.current = undefined; setError("");
    const hit = seen.get(seenKey(devId, threadId));
    const load = (c: CachedThread) => { rev.current = c.rev; boot.current = c.boot; learning.current = c.meta.learning; show(c.turns); setMeta(c.meta); };
    if (hit) { load(hit); void poll(); }
    else {
      setTurns([]); setMeta(null);
      void readSaved(devId, threadId).then((c) => { // a few milliseconds: then only the changes are asked for
        if (!alive.current) return;
        if (c && !rev.current && !busy.current) { load(c); remember(devId, c); }
        void poll();
      });
    }
    // The timer is the fallback for when the live hints are not arriving; with them, it only double-checks now and then.
    const t = setInterval(() => { if (!document.hidden && (!liveActive(devId) || Date.now() - last.current > 8000)) void poll(); }, 1500);
    return () => {
      alive.current = false; clearInterval(t);
      if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = undefined; const c = seen.get(seenKey(devId, threadId)); if (c) void writeCachedThread(devId, c); } // a pending save is not lost on leaving
    };
  }, [devId, wsId, threadId]);

  // A burst of hints is at most ~2 refetches a second (the server limits how many messages one connection may send).
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLiveEvents((e) => {
    if (e.t !== "changed" || e.dev !== devId || e.ws !== wsId || e.ev !== "chat" || pending.current) return;
    pending.current = setTimeout(() => { pending.current = undefined; void poll(); }, Math.max(100, 450 - (Date.now() - last.current)));
  }, [devId, wsId, threadId]);

  return { turns, meta, error, refresh: poll };
}

/** One exchange. Redrawn only when it changed: while a reply streams, the rest of a long conversation costs nothing. */
type DeskHistory = { sourceLink?: (place: DeskPlace) => string | undefined };
const TASK_HEADER = "[Scheduled task. Do this now, without scheduling it again.]";

function TurnView({ turn, at, latest, canRetry, onRetry, onEdit, threads, onThread, onSendBack, inDesk, sourceLink }: { turn: Turn; at: Place; latest: boolean; canRetry: boolean; onRetry: (t: Turn) => void; onEdit?: (text: string) => void; inDesk: boolean; sourceLink?: string;
  threads?: BranchView[]; onThread?: (turn: Turn, open?: string, on?: "ask") => void; onSendBack?: (turn: Turn, direct: boolean) => void }) {
  const fn = useRef({ onRetry, onEdit, onThread, onSendBack }); fn.current = { onRetry, onEdit, onThread, onSendBack };
  const edit = !!onEdit && latest && turn.state !== "running";
  const tKey = threads?.map((k) => `${k.id}:${k.turns}:${k.running}:${k.last}`).join(",") ?? "";
  return useMemo(() => {
    if (turn.presence) return <div class="chat-presence-event"><Icon name={turn.presence.joined ? "arrow-right" : "arrow-left"} size={13} />
      <span>{turn.presence.people.map((p) => p.name).join(", ")} {turn.presence.joined ? "joined" : "left"}{turn.presence.why && <span class="presence-why"> · {turn.presence.why}</span>}</span>
      <time dateTime={new Date(turn.startedAt).toISOString()}>{new Date(turn.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
    </div>;
    const source = turn.place && (turn.read || turn.place.device || turn.place.thread !== at.threadId);
    const context = (source || !inDesk) && <DeskContext dev={at.devId} turn={turn} source={sourceLink} />;
    if (turn.read) return <div class="turn desk-reading">{context}</div>;
    // Older DM history stores scheduled runs as ordinary prompts with a daemon-authored preamble.
    const scheduled = inDesk && turn.prompt.startsWith(TASK_HEADER + "\n");
    const task = scheduled ? turn.prompt.slice(TASK_HEADER.length).trimStart().split("\n\n[Source chat ", 1)[0] : "";
    const ownMessage = !turn.imported && (turn.message || (!turn.via || turn.via === "queue" || turn.via === "steer" || turn.via === "call" || turn.via === "answer") && (turn.prompt.trim() || turn.attachments.length));
    const user = !unprompted(turn) && <UserMessage turn={turn} at={at} onEdit={edit ? (t) => fn.current.onEdit?.(t) : undefined}
      threads={threads?.filter((k) => k.on === "ask")} onThread={ownMessage && onThread ? (open) => fn.current.onThread?.(turn, open, "ask") : undefined} />;
    return <div class={"turn" + (inDesk && source ? " desk-from-chat" : "")}>
      {context}
      {!scheduled && (inDesk && source && user && turn.state !== "running" ? <details class="desk-prompt"><summary>Original message</summary>{user}</details> : user)}
      <AssistantMessage turn={turn} at={at} latest={latest} compactWork={inDesk} scheduledTask={scheduled ? task : undefined} onRetry={canRetry && !unprompted(turn) ? () => fn.current.onRetry(turn) : undefined}
        threads={threads?.filter((k) => k.on !== "ask")} onThread={!turn.message && onThread ? (open) => fn.current.onThread?.(turn, open) : undefined}
        onSendBack={onSendBack ? (direct) => fn.current.onSendBack?.(turn, direct) : undefined} />
    </div>;
  }, [turn, latest, canRetry, edit, at.devId, at.wsId, at.threadId, at.root, at.who?.name, at.who?.persona?.v, tKey, !!onThread, !!onSendBack, inDesk, sourceLink]);
}

const NEAR = 60;
/** Only the latest messages are drawn; earlier ones follow as you scroll up to them. Drawing a long conversation whole takes a phone seconds, and slows down every word after it. */
const DRAWN = 24, FIRST = 8;
export const drawnFrom = (total: number, ...need: (number | undefined)[]) => Math.max(0, Math.min(total - FIRST, ...need.flatMap((n) => n === undefined || n < 0 ? [] : [n - 4])));
/**
 * The conversation. It follows new text while you are at the bottom, lets go the moment you scroll up (even a little, even mid-reply), and takes
 * hold again when you return or send something. Following is tied to the content's real size, so images, opened steps, a growing message box and
 * an on-screen keyboard are all followed too.
 */
/** Up to which message you had read a conversation when it was opened here, and keep that current while it is on screen. */
function useLastSeen(thread: string, turns: Turn[]): number {
  const [before] = useState(() => seenAt(thread));
  const upTo = Math.max(0, ...turns.slice(-5).map((t) => t.endedAt || t.startedAt));
  useEffect(() => {
    const save = () => { if (!document.hidden && upTo) markSeen(thread, upTo); };
    save();
    document.addEventListener("visibilitychange", save);
    return () => document.removeEventListener("visibilitychange", save);
  }, [thread, upTo]);
  return before;
}

/** Going to one reply of a conversation, open now or about to be. */
let wanted: { thread: string; reply: number; turn?: string } | null = null;
const wantSubs = new Set<() => void>();
export const jumpPending = (thread: string) => wanted?.thread === thread;
/** Where you had scrolled to in each conversation (the reply at the top, and how far into it), unless you were at the end. For this tab. */
const places = new Map<string, { reply: number; into: number }>();
export function jumpTo(thread: string, reply: number) { wanted = { thread, reply }; for (const f of wantSubs) f(); }
/** The address names a message (`m`, from a notification): go there once, and leave the address of the conversation. Called before the conversation is shown. */
export function takeJump(q: URLSearchParams, main: string) {
  const turn = q.get("m"), thread = q.get("side")?.split(".").at(-1) || main;
  if (!turn || !thread) return;
  wanted = { thread, reply: 0, turn };
  const [path, query = ""] = location.hash.split("?"), rest = new URLSearchParams(query);
  rest.delete("m");
  history.replaceState(history.state, "", path + (rest.size ? "?" + rest : ""));
  setTimeout(() => { for (const f of wantSubs) f(); }); // it may be open already
}

export function Transcript({ turns, at: place, who, reading, from, origin, onOrigin, onRetry, onEdit, onQuote, threads, onThread, onSendBack, desk }: { turns: Turn[]; at: Place; who: Speaker; /** Agents reading along right now. */ reading?: PersonaRef[]; from?: HandoverFrom; origin?: BranchOrigin; onOrigin?: () => void; onRetry?: (turn: Turn) => void; onEdit?: (text: string) => void; onQuote?: (text: string) => void; desk?: DeskHistory;
  /** In a side thread: pass one reply (with what was asked) to the main conversation, now or into its message box. */
  onSendBack?: (turn: Turn, direct: boolean) => void;
  /** This conversation's side threads, and opening one (or a new one, without `open`) from a reply. */
  threads?: BranchView[]; onThread?: (turn: Turn, open?: string, on?: "ask") => void }) {
  const at: Place = { ...place, who };
  const box = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null), rows = useRef<HTMLDivElement>(null), newMark = useRef<HTMLDivElement>(null);
  // "New since you left": the replies that arrived while this conversation was not open here
  // (only replies from while you were away: ones that start while it is open here, your own included, you watch arrive)
  const lastSeen = useLastSeen(at.threadId, turns);
  const [openedAt] = useState(() => Date.now());
  // Messages that appear while this is open make an entrance (styles/effects.css). So does the first one of a chat you just started.
  const [known] = useState(() => new Set(turns.length === 1 && turns[0]!.state === "running" && Date.now() - turns[0]!.startedAt < 5000 ? [] : turns.map((t) => t.id)));
  const firstNew = lastSeen ? turns.findIndex((t, i) => i > 0 && t.startedAt > lastSeen && t.startedAt <= openedAt && !t.imported) : -1;
  const lastNew = firstNew > 0 ? turns.findLastIndex((t) => t.startedAt <= openedAt) : -1;
  const newCount = firstNew > 0 ? lastNew - firstNew + 1 : 0;
  const [newShown, setNewShown] = useState(true);
  // selecting words in a reply offers to quote them in the message box
  const [quote, setQuote] = useState<{ text: string; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!onQuote) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const sel = document.getSelection(), b = box.current, text = sel?.toString().trim() ?? "";
      if (!sel || !b || !text || !sel.rangeCount || !sel.anchorNode || !b.contains(sel.anchorNode) || !(sel.anchorNode.parentElement?.closest(".reply"))) { setQuote(null); return; }
      const r = sel.getRangeAt(0).getBoundingClientRect(), w = b.parentElement!.getBoundingClientRect();
      setQuote({ text: text.slice(0, 2000), x: Math.min(Math.max(r.left + r.width / 2 - w.left, 60), w.width - 60), y: Math.max(r.top - w.top - 40, 4) });
    };
    const on = () => { clearTimeout(t); t = setTimeout(check, 180); };
    document.addEventListener("selectionchange", on);
    return () => { clearTimeout(t); document.removeEventListener("selectionchange", on); };
  }, [!!onQuote]);
  const follow = useRef(true), top = useRef(0);
  const back = useRef(places.get(at.threadId)), held = useRef(false); // the place to go back to; whether you were taken to a place (new replies then leave you there)
  const [away, setAway] = useState(false), [fresh, setFresh] = useState(false);
  const lastTurn = turns[turns.length - 1], newest = lastTurn?.id;
  const toEnd = () => { const b = box.current; if (b) { b.scrollTop = b.scrollHeight; top.current = b.scrollTop; } };
  useEffect(() => { // a message you sent brings you back down; one from the calendar does not pull you away from what you are reading
    if (!follow.current && (lastTurn?.via && lastTurn.via !== "steer" && lastTurn.via !== "call" || held.current && lastTurn && lastTurn.startedAt <= openedAt)) { setFresh(true); return; }
    follow.current = true; setAway(false); setFresh(false); toEnd();
    if (turns.length - drawn > DRAWN * 4 && !back.current && wanted?.thread !== at.threadId) setStart(turns.length - DRAWN); // open for long: what was drawn long ago goes
  }, [newest]);
  useEffect(() => { if (!follow.current) setFresh(true); }, [lastTurn?.rev]);
  const shownTurns = useRef(turns); shownTurns.current = turns;
  // The first message that is drawn. What was at the top stays under your eyes when earlier ones are added above it.
  const begin = () => drawnFrom(turns.length, back.current?.reply, wanted?.thread !== at.threadId ? undefined : wanted.turn ? turns.findIndex((t) => t.id === wanted!.turn) : wanted.reply - 1);
  const [start, setStart] = useState(begin), had = useRef(turns.length), anchor = useRef<{ el: Element; y: number } | null>(null), then = useRef<(() => void) | null>(null);
  if (!had.current && turns.length) { had.current = turns.length; const n = begin(); if (n !== start) setStart(n); }
  const drawn = Math.min(start, Math.max(0, turns.length - 1));
  const drawFrom = (n: number) => {
    if (n >= drawn) return;
    const b = box.current, y = b?.getBoundingClientRect().top ?? 0, el = [...rows.current?.children ?? []].find((x) => x.getBoundingClientRect().bottom > y);
    anchor.current = el && !follow.current ? { el, y: el.getBoundingClientRect().top } : null;
    setStart(Math.max(0, n));
  };
  const drawOlder = () => drawFrom(drawn - DRAWN);
  // Opened with just the last few, so it is there at once; the rest of the usual number follows once those are on the screen.
  useEffect(() => {
    if (drawn <= 0 || turns.length - drawn >= DRAWN) return;
    let t = 0;
    const f = requestAnimationFrame(() => { t = window.setTimeout(() => drawFrom(drawn - FIRST)); });
    return () => { cancelAnimationFrame(f); clearTimeout(t); };
  }, [drawn]);
  useLayoutEffect(() => {
    const b = box.current, a = anchor.current; anchor.current = null;
    if (b && a?.el.isConnected) { const off = a.el.getBoundingClientRect().top - a.y; if (Math.abs(off) > 1) b.scrollTop += off; top.current = b.scrollTop; }
    else if (b && follow.current) toEnd();
    if (b && drawn > 0 && b.scrollHeight < b.clientHeight * (turns.length - drawn < DRAWN ? 1 : 2)) drawFrom(drawn - FIRST); // too little to fill the screen, or to scroll in
    const f = then.current; then.current = null; f?.();
  }, [drawn]);
  useEffect(() => { // the browser's own search only finds what is drawn
    const key = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") drawFrom(0); };
    addEventListener("keydown", key); return () => removeEventListener("keydown", key);
  }, [drawn]);
  const seek = () => {
    if (wanted?.thread !== at.threadId) return;
    const n = wanted.turn ? shownTurns.current.findIndex((t) => t.id === wanted!.turn) + 1 : wanted.reply;
    if (n > 0 && n - 1 < drawn) return drawFrom(n - 5); // drawn first, then found
    const reply = rows.current?.children[n - 1 - drawn];
    const el = wanted.turn && reply?.querySelector(".ask-open") || reply; // a question: its card, not the start of a long reply
    if (!el) { if (wanted.turn && shownTurns.current.length) wanted = null; return; }
    wanted = null; back.current = undefined; held.current = true; follow.current = false; setAway(true);
    el.scrollIntoView({ block: el === reply ? "start" : "center" }); el.classList.remove("found"); void (el as HTMLElement).offsetWidth; el.classList.add("found");
  };
  const goBack = () => {
    const p = back.current;
    if (p && p.reply < drawn) return drawFrom(p.reply - 4);
    const el = p && rows.current?.children[p.reply - drawn] as HTMLElement | undefined, b = box.current;
    if (!p || !el || !b) return;
    back.current = undefined; held.current = true; follow.current = false; setAway(true);
    b.scrollTop += el.getBoundingClientRect().top - b.getBoundingClientRect().top + p.into; top.current = b.scrollTop;
  };
  useEffect(() => { seek(); goBack(); wantSubs.add(seek); return () => { wantSubs.delete(seek); }; }, [at.threadId, turns.length, drawn]);
  useEffect(() => {
    const ro = new ResizeObserver(() => { if (follow.current) toEnd(); });
    ro.observe(box.current!); ro.observe(inner.current!);
    return () => ro.disconnect();
  }, []);
  const onScroll = () => {
    const b = box.current!, gap = b.scrollHeight - b.scrollTop - b.clientHeight;
    if (b.scrollTop < top.current - 2 && gap > 4) follow.current = false; // you moved up
    else if (gap < NEAR) { follow.current = true; setFresh(false); }
    top.current = b.scrollTop;
    setAway(gap >= NEAR && !follow.current);
    if (back.current) return; // not there yet
    if (drawn > 0 && b.scrollTop < b.clientHeight * 2) drawOlder();
    clearTimeout(placing.current); placing.current = window.setTimeout(keepPlace, 120); // measuring every row: once the scrolling rests
  };
  const placing = useRef(0), keepPlace = () => {
    const b = box.current;
    placing.current = 0;
    if (!b || back.current) return;
    if (follow.current) { places.delete(at.threadId); return; }
    const y = b.getBoundingClientRect().top, items = [...rows.current!.children], i = items.findIndex((r) => r.getBoundingClientRect().bottom > y);
    if (i >= 0) places.set(at.threadId, { reply: i + drawn, into: y - items[i]!.getBoundingClientRect().top });
  };
  const keepNow = useRef(keepPlace); keepNow.current = keepPlace;
  useLayoutEffect(() => () => { if (placing.current) { clearTimeout(placing.current); keepNow.current(); } }, []);
  // Swipe a message to the left to quote it in the message box.
  useDrag(box, "x", (from, sign) => {
    const el = from.closest<HTMLElement>(".reply, .bubble"), row = el?.closest<HTMLElement>(".turn-wrap");
    if (sign > 0 || !onQuote || !el || !row) return null;
    let far = false;
    row.classList.add("quoting"); el.style.transition = "none";
    return {
      move: (by) => {
        el.style.transform = `translateX(${Math.max(-72, Math.min(0, by))}px)`;
        if (far !== by < -56) { far = !far; row.classList.toggle("far", far); if (far) tick(); }
      },
      end: (by) => {
        el.style.transition = "transform .16s ease-out"; el.style.transform = "translateX(0)";
        setTimeout(() => { el.style.transition = el.style.transform = ""; row.classList.remove("quoting", "far"); }, 170);
        const said = el.matches(".reply") ? [...el.querySelectorAll<HTMLElement>(".md")] : [el], text = said.map((x) => x.innerText).join("\n").trim().replace(/\n{2,}/g, "\n");
        if (by !== null && by < -56 && text) onQuote(text.length > 300 ? text.slice(0, 300).trimEnd() + "…" : text);
      },
    };
  }, !!onQuote);
  const jump = () => { const b = box.current!; setFresh(false); b.scrollTo({ top: b.scrollHeight, behavior: "smooth" }); };
  return (
    <div class="transcript-wrap">
      <div class="transcript" ref={box} onScroll={onScroll} role="log" aria-live="off" aria-label="Conversation" tabIndex={0}>
        <div class="transcript-in" ref={inner}>
          {origin && drawn === 0 && <ThreadOpeningMessage message={origin} at={at} onOpen={onOrigin} />}
          {drawn > 0 && <button type="button" class="btn btn-ghost btn-sm older" onClick={() => { follow.current = false; drawOlder(); }}>Earlier messages</button>}
          <div class="transcript-turns" ref={rows}>
          {turns.slice(drawn).map((t, k) => {
            const i = k + drawn, prev = turns[i - 1], hidden = t.participating && t.quiet && !t.blocks.length;
            return (
              <div class={"turn-wrap" + (t === lastTurn && !known.has(t.id) ? " entering" : "")} key={t.id} hidden={hidden}>
                {(!prev || dayKey(shownAt(prev)) !== dayKey(shownAt(t))) && <div class="divider day">{dayLabel(shownAt(t))}</div>}
                {i === firstNew && <div class="divider new-since" ref={newMark} role="separator">New since you left</div>}
                <TurnView turn={t} at={at} inDesk={!!desk} sourceLink={t.place && desk?.sourceLink?.(t.place)} latest={t === lastTurn} canRetry={!!onRetry && !t.imported && t === lastTurn && t.state !== "done" && t.state !== "running"} onRetry={(x) => onRetry?.(x)} onEdit={onEdit}
                  threads={threads?.filter((k) => k.turn === t.id && (k.turns > 0 || k.running))} onThread={onThread} onSendBack={onSendBack} />
                {from && t.imported && !turns[i + 1]?.imported && <div class="divider" role="separator">{from.fork ? "Forked from" : "Taken over from"} {from.agent} on {from.device}</div>}
              </div>
            );
          })}
          </div>
          {!!reading?.length && <ReadingNow dev={at.devId} who={reading} />}
        </div>
      </div>
      {away && <button type="button" class="jump" onClick={jump} aria-label="Go to the latest message"><Icon name="arrow-down" size={16} />{fresh && <span>New</span>}</button>}
      {newCount > 0 && newShown && !(lastTurn && lastTurn.startedAt > openedAt) && <div class="since-pill" role="status">
        <span>{newCount} new {newCount === 1 ? "reply" : "replies"} since you left</span>
        <button type="button" class="btn btn-ghost btn-sm" onClick={() => { const show = () => newMark.current?.scrollIntoView({ behavior: "smooth", block: "start" }); if (firstNew < drawn) { then.current = show; follow.current = false; drawFrom(firstNew - 2); } else show(); setNewShown(false); }}>Show</button>
        <IconButton icon="x" label="Dismiss" onClick={() => setNewShown(false)} />
      </div>}
      {quote && onQuote && <button type="button" class="quote-btn" style={{ left: quote.x + "px", top: quote.y + "px" }}
        onMouseDown={(e) => e.preventDefault()} onClick={() => { onQuote(quote.text); document.getSelection()?.removeAllRanges(); setQuote(null); }}>
        <Icon name="message" size={13} />Ask about this
      </button>}
    </div>
  );
}
