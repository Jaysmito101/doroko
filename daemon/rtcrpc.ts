import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { randomBytes } from "node:crypto";
import { acceptKeyExchange, isPqEnvelope, type PqAnswer, type PqOffer, type PqSession } from "../shared/pqc.ts";
import * as terminal from "./terminal.ts";
import { parseServerMsg, validDataChannelSdp } from "../shared/protocol.ts";
import type { RpcResponse } from "../shared/rpc.ts";
import { PING, PONG, RPC_CHANNEL, RTC_ID, RTC_LIMITS, Reassembler, toFrames, type RtcIceServer, type RtcReply } from "../shared/rtcrpc.ts";
import type { Logger } from "./log.ts";
import { iceServers, setLocalAndGather } from "./shellrtc.ts";
import { setWatched } from "./watch.ts";

/**
 * The device's end of the dashboard's direct request channel (see shared/rtcrpc.ts). One channel per tab connection; requests are
 * decrypted with the channel's own PqSession and run like any dashboard request; replies go back the same way.
 */
type Exec = (method: string, params: unknown) => Promise<RpcResponse>;
type Conn = {
  id: string; client: string; pc: RTCPeerConnection; ch?: RTCDataChannel; sess: PqSession; exec: Exec; pairingOnly: boolean;
  at: number; born: number; inflight: number; frame: number; rx: Promise<void>; tx: Promise<void>; asm: Reassembler; closed: boolean;
  /** Workspaces this tab watches: their changes are pushed to it on this channel (never through the server). */
  sessions: Set<string>; logger: Logger;
  watch: Set<string>;
};
const WS_ID = /^[A-Za-z0-9_-]{1,64}$/, MAX_WATCH = 20;
export function inboxChanged() {
  for (const c of conns.values()) if (!c.pairingOnly) send(c, { id: "", ok: true, result: { inbox: true } });
}

/** Tell each tab only about the workspaces it watches. */
function rewatch() {
  const all = new Set<string>();
  for (const c of conns.values()) for (const w of c.watch) all.add(w);
  setWatched([...all], (ws, ev) => { for (const c of conns.values()) if (c.watch.has(ws)) send(c, { id: "", ok: true, result: { ev: { ws, kind: ev } } }); });
}
const conns = new Map<string, Conn>();
const MAX_LIFE_MS = 12 * 3600_000;

// Results kept for resends, per client: a request that comes again (same client and id) gets the same answer, never a second run.
const done = new Map<string, { at: number; chars: number; res: RpcResponse }>();
const running = new Map<string, Promise<RpcResponse>>();
let doneChars = 0;
function remember(key: string, res: RpcResponse) {
  let chars = 0;
  try { chars = JSON.stringify(res).length; } catch { return; }
  if (chars > RTC_LIMITS.doneChars / 4) return; // too big to keep: a resend of it runs again only if it is safe to (the tab decides)
  done.set(key, { at: Date.now(), chars, res }); doneChars += chars;
  const now = Date.now();
  for (const [k, v] of done) {
    if (done.size <= RTC_LIMITS.doneCount && doneChars <= RTC_LIMITS.doneChars && now - v.at <= RTC_LIMITS.doneMs) break;
    done.delete(k); doneChars -= v.chars;
  }
}

function close(c: Conn) {
  if (c.closed) return;
  c.closed = true;
  for (const session of c.sessions) terminal.handleMessage(c.logger, { t: "terminal", session, action: "close" }, () => {});
  c.sessions.clear();
  conns.delete(c.id);
  if (c.watch.size) rewatch();
  try { c.ch?.close(); } catch {}
  try { c.pc.close(); } catch {}
}

let sweeper: ReturnType<typeof setInterval> | undefined;
function sweep() {
  const now = Date.now();
  for (const c of [...conns.values()]) if (now - c.at > RTC_LIMITS.idleMs || now - c.born > MAX_LIFE_MS) close(c);
  if (!conns.size && sweeper) { clearInterval(sweeper); sweeper = undefined; }
}

function send(c: Conn, reply: RtcReply) {
  c.tx = c.tx.then(async () => {
    if (c.closed || c.ch?.readyState !== "open") return;
    const env = await c.sess.encrypt("s", reply); // sequence numbers are assigned in send order
    for (const f of toFrames(JSON.stringify(env), c.frame++)) c.ch.send(f);
  }).catch(() => close(c));
}

async function handle(c: Conn, text: string) {
  let env: unknown;
  try { env = JSON.parse(text); } catch { return close(c); }
  if (!isPqEnvelope(env, RTC_LIMITS.doneChars * 4)) return close(c);
  let req: { id?: unknown; method?: unknown; params?: unknown };
  try { req = await c.sess.decrypt("c", env); } catch { return close(c); } // not from the tab this channel was opened with
  if (!req || typeof req.id !== "string" || !RTC_ID.test(req.id) || typeof req.method !== "string" || req.method.length > 64) return close(c);
  const id = req.id, key = `${c.pairingOnly ? "pair:" : ""}${c.client}:${id}`;
  if (c.pairingOnly && req.method !== "account.status" && req.method !== "account.pin") {
    return send(c, { id, ok: false, error: "only device authorization is available on this connection" });
  }
  if (req.method === "terminal.signal") {
    const m = parseServerMsg(JSON.stringify(req.params));
    if (m?.t !== "terminal" || !["open", "close", "e2e"].includes(m.action))
      return send(c, { id, ok: false, error: "Invalid session message" });
    const session = m.session;
    if (m.action === "open") {
      if (c.sessions.size >= 8 || [...conns.values()].some(peer => peer.sessions.has(session)))
        return send(c, { id, ok: false, error: "Session unavailable" });
      c.sessions.add(session);
    } else if (!c.sessions.has(session)) return send(c, { id, ok: false, error: "Session ended" });
    terminal.handleMessage(c.logger, m, event => {
      if (!c.sessions.has(session)) {
        if (event.event === "ready") terminal.handleMessage(c.logger, { t: "terminal", session, action: "close" }, () => {});
        return;
      }
      if (event.event === "exit" || event.event === "error") c.sessions.delete(session);
      send(c, { id: "", ok: true, result: { terminal: event } });
    });
    if (m.action === "close") c.sessions.delete(session);
    return send(c, { id, ok: true, result: {} });
  }
  if (req.method === "watch.set") { // this tab's open workspaces: their changes come back on this channel
    const list = Array.isArray((req.params as { ws?: unknown })?.ws) ? ((req.params as { ws: unknown[] }).ws).filter((w): w is string => typeof w === "string" && WS_ID.test(w)).slice(0, MAX_WATCH) : [];
    c.watch = new Set(list); rewatch();
    return send(c, { id, ok: true, result: { watching: list.length } });
  }
  const kept = done.get(key);
  if (kept) return send(c, { id, ...kept.res });
  const pending = running.get(key);
  if (pending) { void pending.then((res) => send(c, { id, ...res })); return; } // resent while still running: answered when it ends
  if (c.inflight >= RTC_LIMITS.inflight) return send(c, { id, ok: false, error: "device busy" });
  c.inflight++;
  const run = c.exec(req.method, req.params).catch((e): RpcResponse => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
  running.set(key, run);
  void run.then((res) => { // not awaited: the next request is decrypted and started while this one runs
    running.delete(key); c.inflight--;
    if (res.ok || res.error !== "device busy") remember(key, res); // "device busy" ran nothing: asking again must try again
    send(c, { id, ...res });
  });
}

function attach(logger: Logger, c: Conn, ch: RTCDataChannel) {
  if (c.closed || ch.label !== RPC_CHANNEL || c.ch) { try { ch.close(); } catch {} return; }
  c.ch = ch;
  ch.stateChange.subscribe((state) => { if (state === "closed") close(c); });
  ch.onMessage.subscribe((raw) => {
    if (c.closed) return;
    c.at = Date.now();
    const text = typeof raw === "string" ? raw : Buffer.from(raw as Uint8Array).toString("utf8");
    if (text === PING) { try { ch.send(PONG); } catch {} return; }
    const whole = c.asm.add(text);
    if (whole === "bad") return close(c);
    if (whole === null) return;
    c.rx = c.rx.then(() => handle(c, whole)).catch(() => close(c)); // decrypted in arrival order; requests then run side by side
  });
}

/**
 * Answer a tab's `rtc.open`. Called only from inside an authenticated device E2E session (daemon/rpc.ts), so the offer and the key
 * exchange come from the verified tab, never from the server.
 */
export async function open(logger: Logger, a: { sdp: string; offer: PqOffer; client: string; ice: RtcIceServer[] }, exec: Exec, pairingOnly: boolean): Promise<{ sdp: string; answer: PqAnswer }> {
  if (!validDataChannelSdp(a.sdp) || !RTC_ID.test(a.client)) throw new Error("invalid direct connection offer");
  while (conns.size >= RTC_LIMITS.channels) { const oldest = [...conns.values()].sort((x, y) => x.at - y.at)[0]; if (!oldest) break; close(oldest); }
  const { answer, session } = await acceptKeyExchange(a.offer);
  const servers = [...iceServers(), ...a.ice.filter((s) => s.urls.startsWith("turn"))];
  const pc = new RTCPeerConnection({ iceServers: servers as any });
  const now = Date.now();
  const c: Conn = { id: randomBytes(8).toString("hex"), client: a.client, pc, sess: session, exec, pairingOnly, at: now, born: now, inflight: 0, frame: 0, rx: Promise.resolve(), tx: Promise.resolve(), asm: new Reassembler(), closed: false, logger, sessions: new Set(), watch: new Set() };
  conns.set(c.id, c);
  sweeper ??= setInterval(sweep, 10_000);
  pc.onDataChannel.subscribe((ch) => attach(logger, c, ch));
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") close(c); };
  setTimeout(() => { if (!c.closed && c.ch?.readyState !== "open") close(c); }, RTC_LIMITS.connectMs + 5_000);
  try {
    await pc.setRemoteDescription({ type: "offer", sdp: a.sdp });
    await setLocalAndGather(pc, await pc.createAnswer(), servers.length > 0);
    const sdp = pc.localDescription?.sdp;
    if (!validDataChannelSdp(sdp)) throw new Error("could not create a direct connection answer");
    logger.info(`direct dashboard channel ${c.id} negotiating`);
    return { sdp, answer };
  } catch (e) { close(c); throw e; }
}

export const openCount = () => conns.size;
export function closeAll() { for (const c of [...conns.values()]) close(c); }
