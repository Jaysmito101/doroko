import type { DeskPlan, DeskTarget } from "../shared/desk.ts";
import { bad, type PlanInput } from "./bridge/types.ts";

function time(now: number, seconds?: number, iso?: string) {
  if (seconds === undefined && iso === undefined) return undefined;
  if (seconds !== undefined && iso !== undefined) throw bad("give either a delay or an absolute time");
  if (iso !== undefined && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(iso)) throw bad("use an ISO timestamp with a time zone offset");
  if (iso && new Date(iso.slice(0, 10) + "T00:00:00Z").toJSON()?.slice(0, 10) !== iso.slice(0, 10)) throw bad("invalid calendar date");
  const at = seconds !== undefined ? now + seconds * 1000 : Date.parse(iso!);
  if (at <= now || !Number.isFinite(new Date(at).getTime())) throw bad("choose a valid time in the future");
  return at;
}

export function makePlan(id: string, kind: DeskPlan["kind"], input: PlanInput, here: DeskTarget | undefined, host: string, now = Date.now()): DeskPlan {
  const target = (thread: string, device?: string): DeskTarget => {
    if (!/^[a-f0-9]{16}$/.test(thread)) throw bad("use a chat ID from chats.list");
    return { thread, ...(device && device.toLowerCase() !== host.toLowerCase() ? { device } : {}) };
  };
  const source = input.thread ? target(input.thread, input.device ?? here?.device) : here;
  if (input.device && !input.thread) throw bad("specify the chat ID on that device");
  if (input.replyDevice && (!input.reply || input.reply === "dm")) throw bad("specify a reply chat ID for that device");
  const reply = input.reply === "dm" ? undefined : input.reply ? target(input.reply, input.replyDevice ?? source?.device) : source;
  const task = input.task.trim();
  if (!task) throw bad("give the agent a task");
  if (kind === "watch") {
    if (!source) throw bad("choose a chat to watch with chats.list");
    return { id, kind, task, source, reply, until: time(now, input.durationSec, input.until) };
  }
  const at = time(now, input.afterSec, input.at);
  if (!at) throw bad("give afterSec or at");
  return { id, kind, task, source, reply, at };
}

export function describePlan({ id, kind, task, source, reply, at, until }: DeskPlan) {
  return { id, kind, task, source, reply: reply ?? "dm", at: at && new Date(at).toISOString(), until: until && new Date(until).toISOString() };
}

/** Only these end a request for good. A device that restarts, is offline or has agents switched off for now is asked again later. */
export const GONE = /that chat does not exist any more|keeps agents out|messages from this device are disabled|no such device/i;

/** The chat itself first, then the side threads with something new. A watch that never saw them starts where they are now; one opened later is read from its start. */
export function nextRead(plan: DeskPlan, root: { cursor: string; text: string; children?: { id: string; last: string }[] }): { thread: string; more: boolean } | undefined {
  const there = root.children ?? [];
  const old = plan.children;
  plan.children = Object.fromEntries(there.filter((c) => !old || old[c.id] !== undefined).map((c) => [c.id, old ? old[c.id]! : c.last]));
  const l = [...(root.text && root.cursor !== plan.cursor ? [plan.source!.thread] : []), ...there.filter((c) => c.last && c.last !== plan.children![c.id]).map((c) => c.id)];
  return l.length ? { thread: l[0]!, more: l.length > 1 } : undefined;
}
