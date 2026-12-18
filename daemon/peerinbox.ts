/**
 * A message from another device that arrived while this device's agent could not take it (busy in that workspace, or at the device's
 * limit): it waits here and is tried again every few seconds, for up to 30 minutes. In memory only: a restart forgets it, and the sender was
 * told it was queued, not delivered.
 */
const BUSY = /busy|too many agent runs|still answering/i;
const MAX = 20, EXPIRE_MS = 30 * 60_000, RETRY_MS = 10_000;

type Item = { at: number; start: () => unknown; label: string };
const queue: Item[] = [];
let timer: ReturnType<typeof setInterval> | undefined;

function tick() {
  const now = Date.now();
  for (let i = 0; i < queue.length; ) {
    const it = queue[i]!;
    if (now - it.at > EXPIRE_MS) { queue.splice(i, 1); continue; }
    try { it.start(); queue.splice(i, 1); }
    catch (e) { if (BUSY.test((e as Error).message)) i++; else queue.splice(i, 1); } // still busy: keep waiting; anything else will not get better
  }
  if (!queue.length && timer) { clearInterval(timer); timer = undefined; }
}

/** Start it now, or (when only "busy" stands in the way) wait for a free moment. Returns whether it started. */
export function startOrQueue(start: () => unknown, label: string): { started: boolean } {
  try { start(); return { started: true }; }
  catch (e) {
    if (!BUSY.test((e as Error).message)) throw e;
    if (queue.length >= MAX) throw new Error("too many messages are already waiting for this device's agents");
    queue.push({ at: Date.now(), start, label });
    timer ??= setInterval(tick, RETRY_MS);
    return { started: false };
  }
}
export const waiting = () => queue.length;
export function _reset() { queue.length = 0; if (timer) { clearInterval(timer); timer = undefined; } }
export const _tick = tick;
