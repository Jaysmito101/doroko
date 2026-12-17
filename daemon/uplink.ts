import type { DeviceNotice } from "../shared/bridge.ts";

/**
 * Messages the daemon starts itself (not answers to the server): notices for the person's inbox. main.ts sets the sender while
 * connected to a server that understands them (protocol 17+); otherwise a few recent ones wait here and go out on the next connection.
 */
let sender: ((m: DeviceNotice) => void) | null = null;
const queue: { m: DeviceNotice; at: number }[] = [];
const MAX_QUEUE = 20, MAX_AGE_MS = 60 * 60_000;

export function setSender(fn: ((m: DeviceNotice) => void) | null) {
  sender = fn;
  if (!fn) return;
  const now = Date.now();
  for (const q of queue.splice(0)) if (now - q.at < MAX_AGE_MS) fn(q.m);
}

export function sendNotice(n: Omit<DeviceNotice, "t">) {
  const m: DeviceNotice = { t: "notice", ...n, title: n.title.slice(0, 120), body: n.body.slice(0, 1000) };
  if (sender) { try { sender(m); return; } catch { /* fall through to the queue */ } }
  queue.push({ m, at: Date.now() });
  if (queue.length > MAX_QUEUE) queue.shift();
}
