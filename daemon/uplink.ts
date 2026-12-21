import { randomBytes } from "node:crypto";
import type { DeviceNotice } from "../shared/bridge.ts";
import type { DeviceJob } from "../shared/protocol.ts";

/**
 * What the daemon sends the server on its own (not answers to the server's requests):
 *   job     a queued job the server delivered has finished (protocol 19+)
 *   req     a request of the server, answered with `res`: an agent using the account calendar (protocol 19+)
 * main.ts connects this to the live socket and says which protocol the server speaks; nothing is sent to a server too old to understand
 * it. While disconnected, a few recent job reports wait here and go out on the next connection.
 */
type Out = DeviceJob;
const MIN: Record<Out["t"] | "req", number> = { job: 19, req: 19 };
let link: { send: (m: unknown) => void; protocol: number } | null = null;
const queue: { m: Out; at: number }[] = [];
const MAX_QUEUE = 50, MAX_AGE_MS = 6 * 3600_000;
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

/** Connected to a server speaking `protocol` (or disconnected: null). */
export function connect(l: { send: (m: unknown) => void; protocol: number } | null) {
  link = l;
  if (!l) { for (const [id, p] of pending) { clearTimeout(p.timer); pending.delete(id); p.reject(new Error("disconnected from the server")); } return; }
  const now = Date.now();
  for (const q of queue.splice(0)) if (now - q.at < MAX_AGE_MS) send(q.m);
}

function send(m: Out) {
  if (link && link.protocol >= MIN[m.t]) { try { link.send(m); return; } catch { /* queue it */ } }
  else if (link) return; // connected to a server that cannot use it: drop
  queue.push({ m, at: Date.now() });
  if (queue.length > MAX_QUEUE) queue.shift();
}

/** One sealed stream frame for another of this account's devices. Throws when there is no connection to the server (the stream above ends). */
export function sendFrame(to: string, env: unknown) {
  if (!link) throw new Error("not connected to the Doroko server right now");
  link.send({ t: "pf", to, env });
}

export function sendNotice(n: Omit<DeviceNotice, "t">) {
  const plain = { title: n.title.slice(0, 120), body: n.body.slice(0, 1000) };
  void (async () => {
    let pub: import("../shared/sealbox.ts").InboxPublic | null = null;
    try { pub = (await import("./account.ts")).inboxKey(); } catch { /* not enrolled */ }
    if (!pub) return;
    const { seal } = await import("../shared/sealbox.ts");
    const { loadConfig } = await import("./config.ts");
    const { replica } = await import("./peerruntime.ts");
    const ts = Date.now();
    const id = ts * 4096 + (randomBytes(2).readUInt16BE() & 4095);
    const dev = loadConfig().deviceId;
    const sealed = await seal(pub, JSON.stringify({ ...n, ...plain, dev, ts, id }));
    replica().addNotice(id, sealed);
    (await import("./rtcrpc.ts")).inboxChanged();
  })().catch(() => {});
}
export function sendJob(j: Omit<DeviceJob, "t">) { send({ t: "job", ...j }); }

/** Ask the server something (the account calendar). Fails at once when not connected to a server that supports it. */
export function request<T = unknown>(method: string, params: unknown, timeoutMs = 20_000): Promise<T> {
  if (!link) return Promise.reject(new Error("not connected to the Doroko server right now; try again shortly"));
  if (link.protocol < MIN.req) return Promise.reject(new Error("the Doroko server is too old for this (update the server)"));
  const id = randomBytes(9).toString("base64url");
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("the server did not answer in time")); }, timeoutMs);
    pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
    try { link!.send({ t: "req", id, method, params }); } catch (e) { clearTimeout(timer); pending.delete(id); reject(e as Error); }
  });
}

/** The server's answer to a request. */
export function onResponse(m: { id: string; ok: boolean; result?: unknown; error?: string }) {
  const p = pending.get(m.id);
  if (!p) return;
  clearTimeout(p.timer); pending.delete(m.id);
  if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error ?? "the server refused the request"));
}
