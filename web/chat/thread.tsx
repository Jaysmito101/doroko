import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { HandoverFrom, ThreadPoll, ThreadSummary, Turn } from "../../shared/agentchat.ts";
import { rpc, toast } from "../api.ts";
import { dayKey, dayLabel } from "../calendar/model.ts";
import { Icon } from "../icons.tsx";
import { liveActive, useLiveEvents, useWatch } from "../live.ts";
import { type Outgoing } from "./composer.tsx";
import { uploadImage } from "./images.ts";
import { AssistantMessage, type Place, UserMessage } from "./message.tsx";

/** Upload attached images, then start (or continue) a turn. Returns the thread summary, or null if it failed (already reported). */
export async function sendMessage(devId: string, wsId: string, o: Outgoing, a: { agent: string; thread?: string; model?: string; effort?: string; steer?: boolean; queue?: boolean }): Promise<ThreadSummary | null> {
  try {
    const ids: string[] = [];
    for (const im of o.images) ids.push(await uploadImage(devId, im.blob));
    return await rpc<ThreadSummary>(devId, "chat.send", {
      ws: wsId, agent: a.agent, prompt: o.text, ...(a.thread ? { thread: a.thread } : {}), ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}),
      ...(ids.length ? { images: ids } : {}), ...(o.mentions.length ? { mentions: o.mentions } : {}), ...(a.steer ? { steer: true } : {}), ...(a.queue ? { queue: true } : {}),
    });
  } catch (e) {
    const m = (e as Error).message;
    toast((a.steer || a.queue) && /still answering|invalid request/.test(m) ? `This device's daemon cannot ${a.queue ? "queue messages" : "steer"} yet: update it, or stop the agent and send again` : m, true);
    return null;
  }
}

/** Follows one thread: loads it, then refetches only what changed, whenever the device says it did (live) or on a timer if the live connection is down. */
export function useThread(devId: string, wsId: string, threadId: string) {
  useWatch(devId, wsId); // Thread views outside a workspace page still need the device's chat change hints.
  const [turns, setTurns] = useState<Turn[]>([]);
  const [meta, setMeta] = useState<ThreadSummary | null>(null);
  const [error, setError] = useState("");
  const rev = useRef(0);
  const busy = useRef(false), again = useRef(false);
  const alive = useRef(true);
  const last = useRef(0); // when we last asked

  const poll = async () => {
    if (busy.current) { again.current = true; return; }
    busy.current = true; last.current = Date.now();
    try {
      do {
        again.current = false;
        const r = await rpc<ThreadPoll>(devId, "chat.thread", { thread: threadId, rev: rev.current });
        if (!alive.current) return;
        rev.current = r.rev; setMeta(r.thread); setError("");
        if (r.turns.length) setTurns((cur) => { const m = new Map(cur.map((t) => [t.id, t])); for (const t of r.turns) m.set(t.id, t); return [...m.values()].sort((a, b) => a.startedAt - b.startedAt); });
      } while (again.current && alive.current);
    } catch (e) { if (alive.current) setError((e as Error).message); }
    finally { busy.current = false; }
  };

  useEffect(() => {
    alive.current = true; rev.current = 0; setTurns([]); setMeta(null); setError("");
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

/** One exchange. Redrawn only when it changed: while a reply streams, the rest of a long conversation costs nothing. */
function TurnView({ turn, at, latest, canRetry, onRetry, onEdit }: { turn: Turn; at: Place; latest: boolean; canRetry: boolean; onRetry: (t: Turn) => void; onEdit?: (text: string) => void }) {
  const fn = useRef({ onRetry, onEdit }); fn.current = { onRetry, onEdit };
  const edit = !!onEdit && latest && turn.state !== "running";
  return useMemo(() => (
    <div class="turn">
      <UserMessage turn={turn} devId={at.devId} onEdit={edit ? (t) => fn.current.onEdit?.(t) : undefined} />
      <AssistantMessage turn={turn} at={at} latest={latest} onRetry={canRetry ? () => fn.current.onRetry(turn) : undefined} />
    </div>
  ), [turn, latest, canRetry, edit, at.devId, at.wsId, at.threadId, at.root]);
}

const NEAR = 60;
/**
 * The conversation. It follows new text while you are at the bottom, lets go the moment you scroll up (even a little, even mid-reply), and takes
 * hold again when you return or send something. Following is tied to the content's real size, so images, opened steps, a growing message box and
 * an on-screen keyboard are all followed too.
 */
export function Transcript({ turns, at, from, onRetry, onEdit }: { turns: Turn[]; at: Place; from?: HandoverFrom; onRetry?: (turn: Turn) => void; onEdit?: (text: string) => void }) {
  const box = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null);
  const follow = useRef(true), top = useRef(0);
  const [away, setAway] = useState(false), [fresh, setFresh] = useState(false);
  const lastTurn = turns[turns.length - 1], newest = lastTurn?.id;
  const toEnd = () => { const b = box.current; if (b) { b.scrollTop = b.scrollHeight; top.current = b.scrollTop; } };
  useEffect(() => { // a message you sent brings you back down; one from the calendar does not pull you away from what you are reading
    if (!follow.current && lastTurn?.via && lastTurn.via !== "steer") { setFresh(true); return; }
    follow.current = true; setAway(false); setFresh(false); toEnd();
  }, [newest]);
  useEffect(() => { if (!follow.current) setFresh(true); }, [lastTurn?.rev]);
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
  };
  const jump = () => { const b = box.current!; setFresh(false); b.scrollTo({ top: b.scrollHeight, behavior: "smooth" }); };
  return (
    <div class="transcript-wrap">
      <div class="transcript" ref={box} onScroll={onScroll} role="log" aria-live="off" aria-label="Conversation" tabIndex={0}>
        <div class="transcript-in" ref={inner}>
          {turns.map((t, i) => {
            const prev = turns[i - 1];
            return (
              <div class="turn-wrap" key={t.id}>
                {(!prev || dayKey(prev.startedAt) !== dayKey(t.startedAt)) && <div class="divider day">{dayLabel(t.startedAt)}</div>}
                <TurnView turn={t} at={at} latest={t === lastTurn} canRetry={!!onRetry && !t.imported && t === lastTurn && t.state !== "done" && t.state !== "running"} onRetry={(x) => onRetry?.(x)} onEdit={onEdit} />
                {from && t.imported && !turns[i + 1]?.imported && <div class="divider" role="separator">Taken over from {from.agent} on {from.device}</div>}
              </div>
            );
          })}
        </div>
      </div>
      {away && <button type="button" class="jump" onClick={jump} aria-label="Go to the latest message"><Icon name="arrow-down" size={16} />{fresh && <span>New</span>}</button>}
    </div>
  );
}
