import { randomBytes } from "node:crypto";
import { alertTag, alertText, decide, inQuiet, noticeHref } from "../shared/alerts.ts";
import type { DeviceNotice } from "../shared/bridge.ts";
import * as relay from "./relay.ts";
import { announced, describe, type Notice } from "./notices.ts";

/**
 * What the daemon asks the server on its own (`req`, answered with `res`): introductions to other devices and relay settings
 * (server/devicerequests.ts). main.ts connects this to the live socket. Notices to the person start here too; they do not involve the server.
 */
let link: { send: (m: unknown) => void } | null = null;
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

/** Connected to the server (or disconnected: null). */
export function connect(l: { send: (m: unknown) => void } | null) {
  link = l;
  relay.connect(l && ((m) => l.send(m)));
  if (!l) { for (const [id, p] of pending) { clearTimeout(p.timer); pending.delete(id); p.reject(new Error("disconnected from the server")); } }
}

let again: () => void = () => {};
/** main.ts: say who this device is once more, over the connection that is open. */
export const onHello = (f: () => void) => { again = f; };
/** This device was authorized, or a key was removed: the server only knows what it is shown. */
export const hello = () => again();
/** Whether there is a connection to the server right now. */
export const linked = () => !!link;

/** Tell the person: into the list on all their devices (sealed to their browsers), and as an alert to the browsers that asked for one while Doroko is closed. */
export function sendNotice(raw: Omit<DeviceNotice, "t">) {
  let n: Notice = raw;
  try { if (!raw.who) n = describe(raw); } catch { /* it still goes out */ }
  n = { ...n, title: n.title.slice(0, 120), body: n.body.slice(0, 1000) };
  void (async () => {
    let pub: import("../shared/sealbox.ts").InboxPublic | null = null;
    try { pub = (await import("./account.ts")).inboxKey(); } catch { /* not enrolled */ }
    if (!pub) return;
    const { seal } = await import("../shared/sealbox.ts");
    const { loadConfig } = await import("./config.ts");
    const { replica } = await import("./peerruntime.ts");
    const { quiet, chats, targets } = replica().alerts(), what = decide(n, chats[n.thread ?? ""], inQuiet(quiet));
    if (what === "drop") return;
    const ts = Date.now();
    const id = ts * 4096 + (randomBytes(2).readUInt16BE() & 4095);
    const dev = loadConfig().deviceId;
    const sealed = await seal(pub, JSON.stringify({ ...n, ...(what === "list" ? { silent: true } : {}), dev, ts, id }));
    replica().addNotice(id, sealed);
    (await import("./rtcrpc.ts")).inboxChanged();
    announced(n, id);
    if (what === "alert" && targets.size) await pushAll(targets, { ...alertText(n), tag: alertTag(n), hash: noticeHref({ ...n, dev, thread: n.thread ?? "" }), ...(n.ask ? { ask: true as const } : {}) });
  })().catch(() => {});
}
/** Returns how many browsers took it. One that no longer exists is forgotten. */
export async function pushAll(targets: Map<string, import("../shared/alerts.ts").PushTarget>, m: import("./push.ts").PushMessage): Promise<number> {
  const { push } = await import("./push.ts"), { appUrl, loadConfig } = await import("./config.ts"), { replica } = await import("./peerruntime.ts");
  const app = appUrl(loadConfig()); // who to ask about these alerts: the address Doroko is opened at, never the person's
  if (!app) return 0;
  const contact = new URL(app).origin;
  const got = await Promise.all([...targets].map(async ([id, to]) => { const r = await push(to, m, contact); if (r === "gone") replica().alerts({ drop: id }); return r; }));
  return got.filter((r) => r === "sent").length;
}

/** Ask the server something. Fails at once when not connected. */
export function request<T = unknown>(method: string, params: unknown, timeoutMs = 20_000): Promise<T> {
  if (!link) return Promise.reject(new Error("not connected to the Doroko server right now; try again shortly"));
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
