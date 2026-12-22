import { useEffect, useRef, useState } from "preact/hooks";
import type { CalEvent, Job, Target } from "../../shared/calendar.ts";
import { CAL_LIMITS } from "../../shared/calendar.ts";
import { api, rpc } from "../api.ts";
import { uploadImageData } from "../chat/images.ts";
import { readCachedSchedule, writeCachedSchedule } from "../chats-cache.ts";
import type { Directory } from "./directory.tsx";

/**
 * The calendar as the devices hold it (daemon/schedule.ts): every device keeps its own tasks and queue, read and changed here over the
 * tab's direct encrypted channel to it. The server holds none of it. What a device said last is cached in this browser (encrypted), so an
 * offline device's tasks still show, marked as such.
 */
export type Schedule = { events: CalEvent[]; jobs: Job[] };
type DeviceSchedule = Schedule & { savedAt?: number };

export function useSchedules(dir: Directory, pollMs = 20_000) {
  const [byDev, setByDev] = useState<Record<string, DeviceSchedule & { stale: boolean }>>({});
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);
  const ids = dir.devices.map((d) => `${d.id}:${d.online ? 1 : 0}`).join(",");
  const reload = async () => {
    const next: Record<string, DeviceSchedule & { stale: boolean }> = {};
    // A device's tasks always run on it. Ones stamped with an older id of the same device (it was paired again) are shown, changed and
    // deleted as its own: otherwise they read "removed device" and every action goes to an id nothing answers.
    const own = (dev: string, s: Schedule): Schedule => ({
      events: s.events.map((e) => e.target.dev === dev ? e : { ...e, target: { ...e.target, dev } }),
      jobs: s.jobs.map((j) => j.target.dev === dev ? j : { ...j, target: { ...j.target, dev } }),
    });
    await Promise.all(dir.devices.map(async (d) => {
      if (d.online) {
        try {
          const s = await rpc<Schedule>(d.id, "schedule.list");
          next[d.id] = { ...own(d.id, s), stale: false };
          void writeCachedSchedule(d.id, s);
          return;
        } catch { /* not authorized yet, or an older daemon: fall back to what we saw last */ }
      }
      const c = await readCachedSchedule<Schedule>(d.id);
      if (c) next[d.id] = { ...own(d.id, c.value), savedAt: c.savedAt, stale: true };
    }));
    if (alive.current) { setByDev(next); setLoading(false); }
  };
  useEffect(() => {
    alive.current = true;
    if (!dir.loading) void reload();
    const t = setInterval(() => { if (!document.hidden) void reload(); }, pollMs);
    return () => { alive.current = false; clearInterval(t); };
  }, [ids, dir.loading]);
  const all = Object.values(byDev);
  return {
    data: loading && !all.length ? null : { events: all.flatMap((s) => s.events), jobs: all.flatMap((s) => s.jobs) } as Schedule,
    stale: Object.entries(byDev).filter(([, s]) => s.stale).map(([id]) => id),
    reload,
  };
}

// ---------------- changing a device's calendar ----------------
export type EventSave = { id?: string; title: string; notes: string; prompt: string; at: number; every?: number; enabled: boolean; target: Target;
  /** Another conversation's transcript given with the task: read now, from its device, and kept with the task on the target device. */
  context?: { dev: string; thread: string } };

const stripDev = ({ dev: _d, ...t }: Target) => t;

export async function saveTask(e: EventSave, previous?: CalEvent): Promise<CalEvent> {
  let context: { dev: string; thread: string; title: string; text: string } | undefined;
  if (e.context && !(previous?.context && previous.context.thread === e.context.thread && previous.context.dev === e.context.dev && previous.target.dev === e.target.dev)) {
    const t = await rpc<{ title: string; text: string }>(e.context.dev, "chat.transcript", { thread: e.context.thread, max: CAL_LIMITS.context });
    context = { dev: e.context.dev, thread: e.context.thread, title: t.title.slice(0, 120), text: t.text.slice(0, CAL_LIMITS.context) };
  }
  const moved = previous && previous.target.dev !== e.target.dev; // to another device: made there, removed here
  const body = { ...(e.id && !moved ? { id: e.id } : {}), title: e.title, notes: e.notes, prompt: e.prompt, at: e.at, ...(e.every ? { every: e.every } : {}), enabled: e.enabled, target: stripDev(e.target), ...(context ? { context } : {}) };
  const saved = await rpc<CalEvent>(e.target.dev, "schedule.save", body);
  if (moved) await rpc(previous!.target.dev, "schedule.delete", { id: previous!.id });
  return saved;
}
export const deleteTask = (e: CalEvent) => rpc(e.target.dev, "schedule.delete", { id: e.id });
export const runNow = (e: { title: string; prompt: string; target: Target }) => rpc<Job>(e.target.dev, "schedule.enqueue", { kind: "task", title: e.title, prompt: e.prompt, target: stripDev(e.target) });
export const jobAction = (j: Job, action: "cancel" | "retry" | "top") => rpc<Job>(j.target.dev, "schedule.job", { id: j.id, action });

// ---------------- tasks the server held before, moved to their devices once ----------------
type LegacyTask = Omit<EventSave, "context"> & { id: string; context?: { dev: string; thread: string; title: string; text: string } };
export async function legacyTasks(): Promise<LegacyTask[]> {
  const r = await api<LegacyTask[]>("/api/calendar/legacy");
  return r.ok && Array.isArray(r.data) ? r.data : [];
}
/** Each old task goes to the device it was for; the server's copies are deleted only once every one of them has moved. */
export async function moveLegacy(tasks: LegacyTask[]): Promise<{ moved: number; left: number }> {
  const moved: string[] = [];
  for (const t of tasks) {
    try {
      await rpc(t.target.dev, "schedule.save", { title: t.title, notes: t.notes, prompt: t.prompt, at: t.at, ...(t.every ? { every: t.every } : {}), enabled: t.enabled, target: stripDev(t.target), ...(t.context ? { context: t.context } : {}) });
      moved.push(t.id);
    } catch { /* offline or not authorized yet: it stays on the server for now */ }
  }
  if (moved.length) await api("/api/calendar/legacy/clear", "POST", { ids: moved });
  return { moved: moved.length, left: tasks.length - moved.length };
}

// ---------------- handing a conversation over (or forking it), device to device ----------------
const HANDOVER_PROMPT = "You have taken over this conversation. Review where the previous agent left off, say in a few lines what state the work is in, then continue it.";
const AGENT_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", opencode: "opencode", antigravity: "Antigravity CLI" };
const hex16 = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, "0")).join("");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Move a conversation to another agent and/or device, or fork it, with the browser as the only go-between: the history goes from one
 * device to the other over the tab's encrypted channels to each, so the server never sees it. Then the source is marked (or removed), the
 * tasks planned for it move along, and the new agent gets a briefing in its queue. A fork copies and leaves the source alone.
 */
export async function handover(h: { from: { dev: string; thread: string; device: string }; to: { dev: string; device: string; ws: string; agent: string; model?: string; effort?: string };
  note: string; removeSource: boolean; fork: boolean }): Promise<{ thread: string; sourceMarked: boolean }> {
  const { from, to } = h;
  if (!h.fork) { // stop it where it is, and wait for the reply to end
    await rpc(from.dev, "chat.stop", { thread: from.thread });
    for (let i = 0; ; i++) {
      const meta = (await rpc<{ thread: { running: boolean; handedOver?: unknown } }>(from.dev, "chat.thread", { thread: from.thread, rev: 1e9 })).thread;
      if (meta.handedOver) throw new Error("that conversation was already handed over");
      if (!meta.running) break;
      if (i >= 19) throw new Error("the agent did not stop; try again in a moment");
      await sleep(500);
    }
  }
  const exp = await rpc<{ title: string; agent: string; workspace: string; turns: number; bundle: string; images?: string[] }>(from.dev, "chat.export", { thread: from.thread, ...(h.fork ? { fork: true } : {}) });
  // Pasted images go device to device through this tab, under the same ids, before the history that refers to them. Best effort: one that
  // cannot be copied is left behind (the target keeps only images it really has).
  if (to.dev !== from.dev) for (const id of exp.images ?? []) {
    try { const im = await rpc<{ data: string }>(from.dev, "chat.image", { id }); await uploadImageData(to.dev, im.data, id); } catch { /* left behind */ }
  }
  const upload = hex16(), total = Math.max(1, Math.ceil(exp.bundle.length / CAL_LIMITS.chunk));
  if (total > 100) throw new Error("the conversation is too large to hand over");
  for (let seq = 0; seq < total; seq++) await rpc(to.dev, "chat.import.chunk", { upload, seq, total, data: exp.bundle.slice(seq * CAL_LIMITS.chunk, (seq + 1) * CAL_LIMITS.chunk) });
  const imp = await rpc<{ id: string; title: string }>(to.dev, "chat.import", {
    ws: to.ws, upload, agent: to.agent, ...(to.model ? { model: to.model } : {}), ...(to.effort ? { effort: to.effort } : {}),
    from: { agent: (AGENT_LABEL[exp.agent] ?? exp.agent).slice(0, 40), device: from.device.slice(0, 64), workspace: String(exp.workspace).slice(0, 128), title: String(exp.title).slice(0, 80), ...(h.fork ? { fork: true } : {}) },
  });
  const target = { ws: to.ws, agent: to.agent, ...(to.model ? { model: to.model } : {}), ...(to.effort ? { effort: to.effort } : {}), thread: imp.id };
  if (h.fork) {
    if (h.note) await rpc(to.dev, "schedule.enqueue", { kind: "handover", title: `Fork: ${imp.title}`.slice(0, 120), prompt: h.note, target, priority: 10 });
    return { thread: imp.id, sourceMarked: true };
  }
  let sourceMarked = true;
  try { await rpc(from.dev, "chat.handedover", { thread: from.thread, to: { dev: to.dev, device: to.device, ws: to.ws, thread: imp.id, agent: to.agent }, remove: h.removeSource }); }
  catch { sourceMarked = false; }
  // work planned for this conversation follows it to the new agent
  try {
    const planned = (await rpc<Schedule>(from.dev, "schedule.list")).events.filter((e) => e.target.thread === from.thread && e.nextAt !== null);
    for (const e of planned) {
      await rpc(to.dev, "schedule.save", { title: e.title, notes: e.notes, prompt: e.prompt, at: e.nextAt ?? e.at, ...(e.every ? { every: e.every } : {}), enabled: e.enabled, target });
      await rpc(from.dev, "schedule.delete", { id: e.id });
    }
  } catch { /* the conversation moved; its tasks can be moved by hand */ }
  await rpc(to.dev, "schedule.enqueue", { kind: "handover", title: `Handover: ${imp.title}`.slice(0, 120), prompt: h.note || HANDOVER_PROMPT, target, priority: 10 });
  return { thread: imp.id, sourceMarked };
}
