/**
 * A channel relayed by the Doroko server, for when WebRTC cannot connect two ends (Account → Relay, off until the person turns it on).
 * It stands in for a DataChannel: an ordered pipe of opaque frames between a browser and a device, or between two devices. The frames are
 * sealed by the channel above with keys the server never has (daemon/sealedwire.ts, shared/rtcrpc.ts); the server sees who talks to whom,
 * when and how much, and forwards the rest unread (server/relay.ts).
 *
 * A WebSocket tells its sender nothing about the far end, so the receiver acknowledges what it took and the sender keeps at most a window
 * under way. That is `bufferedAmount`, used like a DataChannel's: small messages still overtake big ones, and the server never holds much.
 */
export const RELAY_ID = /^[A-Za-z0-9_-]{16,32}$/;
export const RELAY_MAX_CHARS = 40_000;
/** Why the server ended a relayed channel. */
export const RELAY_ENDS = { off: "the server relay is turned off", offline: "the other end is not connected to the server", busy: "too much traffic through the server relay", gone: "the other end left" } as const;
export type RelayEnd = keyof typeof RELAY_ENDS;
export type RelayBody = { d: string } | { ack: number } | { end: RelayEnd };
/** Between an end and the server. `to` names the device a channel is for (only the end that opens it says so); `from` the device a frame is from ("" for a browser). */
export type RelayOut = { t: "relay"; ch: string; to?: string } & RelayBody;
export type RelayIn = { t: "relay"; ch: string; from?: string } & RelayBody;

const DEV = /^[A-Za-z0-9_-]{1,32}$/;
export function relayBody(m: any): RelayBody | null {
  if (typeof m?.d === "string") return m.d.length >= 1 && m.d.length <= RELAY_MAX_CHARS && /^(?:t|b[A-Za-z0-9+/=]*$)/.test(m.d) ? { d: m.d } : null;
  if (m?.ack !== undefined) return Number.isSafeInteger(m.ack) && m.ack > 0 ? { ack: m.ack } : null;
  return typeof m?.end === "string" && Object.hasOwn(RELAY_ENDS, m.end) ? { end: m.end as RelayEnd } : null;
}
export function parseRelay(m: any, who: "to" | "from"): any {
  if (m?.t !== "relay" || typeof m.ch !== "string" || !RELAY_ID.test(m.ch)) return null;
  const body = relayBody(m), dev = m[who];
  if (!body || (dev !== undefined && (typeof dev !== "string" || !(DEV.test(dev) || (who === "from" && dev === ""))))) return null;
  return { t: "relay", ch: m.ch, ...(dev !== undefined ? { [who]: dev } : {}), ...body };
}

const toB64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
const fromB64 = (s: string): Uint8Array<ArrayBuffer> => { const x = atob(s), b = new Uint8Array(x.length); for (let i = 0; i < x.length; i++) b[i] = x.charCodeAt(i); return b; };
const ACK_EVERY = 48 * 1024;

/** One end of a relayed channel. `post` hands a frame to the server's socket and throws when there is none. */
export class RelayPipe {
  open = true;
  /** Frames that come before anyone listens wait for it. */
  set onmessage(f: (data: string | Uint8Array<ArrayBuffer>) => void) { this.hear = f; for (const d of this.early.splice(0)) f(d); }
  private hear?: (data: string | Uint8Array<ArrayBuffer>) => void;
  private early: (string | Uint8Array<ArrayBuffer>)[] = [];
  /** The far end took something: there may be room to send more. */
  onroom: () => void = () => {};
  onclose: (why: string) => void = () => {};
  private sent = 0;
  private acked = 0;
  private got = 0;
  private told = 0;
  constructor(readonly ch: string, private post: (b: RelayBody) => void) {}
  get bufferedAmount() { return this.sent - this.acked; }
  send(data: string | Uint8Array) {
    if (!this.open) throw new Error("the relayed channel is closed");
    const d = typeof data === "string" ? "t" + data : "b" + toB64(data);
    this.sent += d.length;
    this.post({ d });
  }
  receive(b: RelayBody) {
    if (!this.open) return;
    if ("end" in b) return this.finish(RELAY_ENDS[b.end]);
    if ("ack" in b) {
      if (b.ack <= this.acked || b.ack > this.sent) return;
      this.acked = b.ack;
      return this.onroom();
    }
    this.got += b.d.length;
    if (this.got - this.told >= ACK_EVERY) { this.told = this.got; try { this.post({ ack: this.got }); } catch { /* the socket went: its close ends this */ } }
    let data: string | Uint8Array<ArrayBuffer>;
    try { data = b.d[0] === "t" ? b.d.slice(1) : fromB64(b.d.slice(1)); } catch { return this.close(); }
    if (this.hear) this.hear(data); else if (this.early.length < 64) this.early.push(data); else this.close();
  }
  /** The socket under it went, or the far end closed it. */
  finish(why: string) { if (!this.open) return; this.open = false; this.onclose(why); }
  close() {
    if (!this.open) return;
    try { this.post({ end: "gone" }); } catch { /* nobody to tell */ }
    this.finish("closed");
  }
}
