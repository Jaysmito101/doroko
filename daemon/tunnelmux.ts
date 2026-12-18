/**
 * Many TCP connections over one ordered stream of frames (the encrypted stream of daemon/peer.ts carries them; this module knows nothing of keys).
 *
 *   initiator  (the device where you open localhost:PORT)   attach(socket, remotePort)
 *   responder  (the device that runs the service)           connects out to 127.0.0.1:remotePort when a connection opens, if `allow` says that port is exposed
 *
 * Frames (plain objects here; sealed by the layer below):
 *   { k:"open", c, port }  { k:"opened", c }  { k:"fail", c, e }  { k:"data", c, d: base64 }  { k:"ack", c, n }  { k:"close", c }  { k:"ping" }
 *
 * Flow control: each direction of each connection may have at most WINDOW bytes sent and not yet acknowledged. The receiver acknowledges bytes once
 * they are written to its local socket, so a slow reader slows the sender instead of filling memory anywhere. No buffer in the path is unbounded.
 */
export type Frame = { k: string; c?: number; [key: string]: unknown };
type Sock = Bun.Socket<any>; // its data holds the caller's own fields plus the connection id

export const CHUNK = 24 * 1024;
export const WINDOW = 256 * 1024;
const ACK_EVERY = 32 * 1024;
export const MAX_CONNS = 64;

type Conn = {
  id: number; sock?: Sock; state: "opening" | "open" | "closing" | "closed";
  credit: number;           // bytes we may still send before the other side acknowledges some
  owed: number;             // bytes written locally that we have not acknowledged yet
  out: Buffer[];            // data for the local socket that it has not accepted yet
  pending: Buffer[];        // what the local socket gave us that we may not send yet (no credit): at most one read's worth, because reading stops meanwhile
  closeWhenSent: boolean;   // the local socket closed: say so only after everything it said has gone
  paused: boolean; bytesIn: number; bytesOut: number; port: number;
};

export type MuxOptions = {
  send: (f: Frame) => Promise<void>;
  /** Responder only: may a connection to this local port be opened for the other device? */
  allow?: (port: number) => boolean;
  /** Responder only: how to reach the local service (tests replace it). */
  dial?: (port: number, h: Bun.TCPSocketConnectOptions<{ id: number }>["socket"]) => Promise<Sock>;
  log?: (msg: string) => void;
  onActivity?: () => void;
};

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** 127.0.0.1 first, then ::1 (many dev servers listen on only one of them). Never anything else: this is not a way onto the network. */
async function dialLoopback(port: number, socket: Bun.TCPSocketConnectOptions<{ id: number }>["socket"]): Promise<Sock> {
  try { return await Bun.connect({ hostname: "127.0.0.1", port, socket }); }
  catch { return await Bun.connect({ hostname: "::1", port, socket }); }
}

export class Mux {
  private conns = new Map<number, Conn>();
  private next = 1;
  private closedAll = false;
  constructor(private o: MuxOptions) {}

  get count() { return this.conns.size; }
  /** The local ports this end is currently connected to (responder) or leading to (initiator), once each. */
  portsInUse(): number[] { return [...new Set([...this.conns.values()].map((c) => c.port))].sort((a, b) => a - b); }
  stats() { let i = 0, out = 0; for (const c of this.conns.values()) { i += c.bytesIn; out += c.bytesOut; } return { connections: this.conns.size, bytesIn: i, bytesOut: out }; }

  // ---------------- initiator ----------------
  /** A local TCP connection that should reach `port` on the other device. */
  attach(sock: Sock, port: number): void {
    if (this.closedAll || this.conns.size >= MAX_CONNS) { sock.data = Object.assign(sock.data ?? {}, { id: 0 }); try { sock.end(); } catch {} return; }
    const c: Conn = { id: this.next++, sock, state: "opening", credit: WINDOW, owed: 0, out: [], pending: [], closeWhenSent: false, paused: false, bytesIn: 0, bytesOut: 0, port };
    sock.data = Object.assign(sock.data ?? {}, { id: c.id }); // the caller's own fields (which mux this socket belongs to) stay
    this.conns.set(c.id, c);
    try { sock.pause(); } catch {} // nothing is read until the other side says the service is there
    this.send({ k: "open", c: c.id, port });
  }

  /** The local side of connection `id` produced bytes. */
  readonly onLocalData = (id: number | undefined, data: Uint8Array) => {
    const c = id === undefined ? undefined : this.conns.get(id);
    if (!c || c.state === "closed") return;
    c.bytesOut += data.length;
    this.o.onActivity?.();
    c.pending.push(Buffer.from(data));
    this.pump(c);
  };
  /** Send what the credit allows; when it runs out, stop reading until the other side acknowledges. */
  private pump(c: Conn) {
    while (c.pending.length && c.credit > 0) {
      const head = c.pending[0]!;
      const n = Math.min(CHUNK, c.credit, head.length);
      c.credit -= n;
      this.send({ k: "data", c: c.id, d: b64(head.subarray(0, n)) });
      if (n < head.length) c.pending[0] = head.subarray(n); else c.pending.shift();
    }
    if (c.pending.length) { if (!c.paused) { c.paused = true; try { c.sock?.pause(); } catch {} } return; }
    if (c.closeWhenSent) { this.send({ k: "close", c: c.id }); this.drop(c); return; }
    if (c.paused && c.credit > 0) { c.paused = false; try { c.sock?.resume(); } catch {} }
  }
  readonly onLocalClose = (id: number | undefined) => {
    if (id === undefined) return;
    const c = this.conns.get(id);
    if (!c || c.state === "closed") return;
    if (c.state === "closing") { this.drop(c); return; }            // the other side asked for this
    if (c.pending.length) { c.closeWhenSent = true; return; }         // it still has things to say that have not gone yet
    this.send({ k: "close", c: id });
    this.drop(c);
  };
  readonly onLocalDrain = (id: number | undefined) => { const c = id === undefined ? undefined : this.conns.get(id); if (c) this.flush(c); };

  // ---------------- both ----------------
  /** A frame from the other side (called in order). */
  async onFrame(f: unknown): Promise<void> {
    if (!f || typeof f !== "object") return;
    const m = f as Frame;
    this.o.onActivity?.();
    if (m.k === "ping") return;
    const id = m.c;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return;
    switch (m.k) {
      case "open": return this.onOpen(id, m.port);
      case "opened": { const c = this.conns.get(id); if (c && c.state === "opening") { c.state = "open"; try { c.sock?.resume(); } catch {} } return; }
      case "fail": { const c = this.conns.get(id); if (c) { this.o.log?.(`connection ${id} refused: ${String(m.e ?? "").slice(0, 100)}`); try { c.sock?.end(); } catch {} this.drop(c); } return; }
      case "data": {
        const c = this.conns.get(id);
        if (!c || c.state === "closed" || typeof m.d !== "string" || m.d.length > CHUNK * 2) return;
        const buf = Buffer.from(m.d, "base64");
        if (buf.length > CHUNK || c.owed + c.out.reduce((n, b) => n + b.length, 0) > WINDOW + CHUNK) { this.fail(c, "flow control broken by the other side"); return; } // it sent more than the window allows
        c.bytesIn += buf.length;
        c.out.push(buf);
        this.flush(c);
        return;
      }
      case "ack": { const c = this.conns.get(id); const n = m.n; if (c && typeof n === "number" && n > 0 && n <= WINDOW * 2) { c.credit += n; this.pump(c); } return; }
      case "close": {
        const c = this.conns.get(id);
        if (!c) return;
        c.state = "closing";           // everything it sent was delivered before this frame: write it out, then end
        if (!c.out.length) { try { c.sock?.end(); } catch {} this.drop(c); } else this.flush(c);
        return;
      }
    }
  }

  /** Responder: end every connection whose port is no longer allowed (the owner unexposed it): revoking access cuts what is already open too. Returns how many. */
  revalidate(): number {
    if (!this.o.allow) return 0;
    let n = 0;
    for (const c of [...this.conns.values()]) if (!this.o.allow(c.port)) { this.fail(c, `port ${c.port} is no longer exposed`); n++; }
    return n;
  }

  private async onOpen(id: number, port: unknown) {
    if (!this.o.allow || this.conns.has(id)) { this.send({ k: "fail", c: id, e: "not accepted here" }); return; }
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || !this.o.allow(port)) { this.send({ k: "fail", c: id, e: `port ${typeof port === "number" ? port : "?"} is not exposed on that device (doroko expose ${typeof port === "number" ? port : "<port>"})` }); return; }
    if (this.conns.size >= MAX_CONNS) { this.send({ k: "fail", c: id, e: "too many connections" }); return; }
    const c: Conn = { id, state: "opening", credit: WINDOW, owed: 0, out: [], pending: [], closeWhenSent: false, paused: false, bytesIn: 0, bytesOut: 0, port };
    this.conns.set(id, c);
    const handlers: Bun.TCPSocketConnectOptions<{ id: number }>["socket"] = {
      open: () => {},
      data: (_s, d) => this.onLocalData(id, d),
      close: () => this.onLocalClose(id),
      error: () => this.onLocalClose(id),
      drain: () => this.onLocalDrain(id),
      connectError: () => {},
    };
    try {
      const sock = await (this.o.dial ?? dialLoopback)(port, handlers);
      if (this.closedAll || !this.conns.has(id)) { try { sock.end(); } catch {} return; }
      sock.data = { id };
      c.sock = sock; c.state = "open";
      this.send({ k: "opened", c: id });
      this.flush(c);
    } catch {
      this.conns.delete(id);
      this.send({ k: "fail", c: id, e: `nothing is listening on 127.0.0.1:${port} there` });
    }
  }

  /** Write what the local socket will take; acknowledge what it has taken. */
  private flush(c: Conn) {
    const sock = c.sock;
    if (!sock || c.state === "opening" || c.state === "closed") return;
    while (c.out.length) {
      const head = c.out[0]!;
      let n = 0;
      try { n = sock.write(head); } catch { this.fail(c, "write failed"); return; }
      if (n < head.length) { c.out[0] = head.subarray(n); this.owe(c, n); return; } // the rest waits for drain
      c.out.shift(); this.owe(c, n);
    }
    this.sendAck(c, true);
    if (c.state === "closing") { try { sock.end(); } catch {} this.drop(c); }
  }
  private owe(c: Conn, n: number) { c.owed += n; if (c.owed >= ACK_EVERY) this.sendAck(c, false); }
  private sendAck(c: Conn, force: boolean) { if (c.owed > 0 && (force || c.owed >= ACK_EVERY)) { const n = c.owed; c.owed = 0; this.send({ k: "ack", c: c.id, n }); } }

  private fail(c: Conn, why: string) { this.o.log?.(`connection ${c.id} ended: ${why}`); this.send({ k: "close", c: c.id }); try { c.sock?.end(); } catch {} this.drop(c); }
  private drop(c: Conn) { c.state = "closed"; c.out = []; c.pending = []; this.conns.delete(c.id); }
  private send(f: Frame) { if (!this.closedAll) this.o.send(f).catch(() => { this.closeAll(); }); } // a stream that cannot send is over

  /** Everything ends (the stream or the device went away). */
  closeAll() {
    if (this.closedAll) return;
    this.closedAll = true;
    for (const c of [...this.conns.values()]) { try { c.sock?.end(); } catch {} c.state = "closed"; }
    this.conns.clear();
  }
}
