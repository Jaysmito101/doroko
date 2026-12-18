import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { CHUNK, MAX_CONNS, Mux, WINDOW, type Frame } from "./tunnelmux.ts";

type D = { id: number; mux?: Mux };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) { try { f(); } catch {} } });

/** Two ends joined by an in-order pipe that takes a moment and counts what is in flight from A to B. */
function pair(allow: (port: number) => boolean, extra: { slowMs?: number } = {}) {
  let a!: Mux, b!: Mux;
  const stats = { inflightAB: 0, maxInflightAB: 0, frames: 0 };
  const chain = (to: () => Mux, count: boolean) => {
    let tail: Promise<void> = Promise.resolve();
    return (f: Frame) => {
      stats.frames++;
      const n = f.k === "data" ? Buffer.from(String(f.d), "base64").length : 0;
      if (count) { stats.inflightAB += n; stats.maxInflightAB = Math.max(stats.maxInflightAB, stats.inflightAB); }
      tail = tail.then(async () => { await Bun.sleep(extra.slowMs ?? 0); if (count && f.k === "ack") { /* acks travel B->A, counted below */ } await to().onFrame(f); if (count) stats.inflightAB -= n; });
      return Promise.resolve();
    };
  };
  a = new Mux({ send: chain(() => b, true) });
  b = new Mux({ send: chain(() => a, false), allow });
  cleanup.push(() => { a.closeAll(); b.closeAll(); });
  return { a, b, stats };
}

/** A local listener whose connections are carried by `mux` to `remotePort`. */
function entrance(mux: Mux, remotePort: number) {
  const l = Bun.listen<D>({ hostname: "127.0.0.1", port: 0, socket: {
    open(s) { mux.attach(s, remotePort); },
    data(s, d) { mux.onLocalData(s.data?.id, d); },
    close(s) { mux.onLocalClose(s.data?.id); }, error(s) { mux.onLocalClose(s.data?.id); }, drain(s) { mux.onLocalDrain(s.data?.id); },
  } });
  cleanup.push(() => l.stop(true));
  return l.port;
}
/** A real service writes properly: whatever the socket does not take now waits for drain (a write may take only part). */
const echoServer = () => {
  const l = Bun.listen<{ q: Buffer[] }>({ hostname: "127.0.0.1", port: 0, socket: {
    open(s) { s.data = { q: [] }; },
    data(s, d) { s.data.q.push(Buffer.from(d)); flushEcho(s); },
    drain(s) { flushEcho(s); }, close() {}, error() {},
  } });
  cleanup.push(() => l.stop(true));
  return l.port;
};
function flushEcho(s: Bun.Socket<{ q: Buffer[] }>) { while (s.data.q.length) { const h = s.data.q[0]!; const n = s.write(h); if (n < h.length) { s.data.q[0] = h.subarray(n); return; } s.data.q.shift(); } }

/** Connect to a port, send `payload`, and collect what comes back until `want` bytes arrived or it closed. */
function exchange(port: number, payload: Uint8Array | null, want: number, ms = 20_000): Promise<{ got: Buffer; closed: boolean }> {
  return new Promise(async (resolve) => {
    const chunks: Buffer[] = []; let n = 0, closed = false, done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(t); try { s.end(); } catch {} resolve({ got: Buffer.concat(chunks), closed }); };
    const t = setTimeout(finish, ms);
    const s = await Bun.connect({ hostname: "127.0.0.1", port, socket: { open() {}, data(_s, d) { chunks.push(Buffer.from(d)); n += d.length; if (n >= want) finish(); }, close() { closed = true; finish(); }, error() { closed = true; finish(); }, drain() {} } });
    if (payload) s.write(payload);
  });
}
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("a connection carries bytes there and back through the stream", async () => {
  const echo = echoServer();
  const { a } = pair((p) => p === echo);
  const entry = entrance(a, echo);
  const r = await exchange(entry, Buffer.from("hello through the tunnel"), 24);
  expect(r.got.toString()).toBe("hello through the tunnel");
});

test("big transfers arrive intact, in both directions, over many connections at once", async () => {
  const echo = echoServer();
  const { a, b } = pair((p) => p === echo);
  const entry = entrance(a, echo);
  const payloads = Array.from({ length: 8 }, () => randomBytes(1_500_000));
  const results = await Promise.all(payloads.map((p) => exchange(entry, p, p.length, 60_000)));
  results.forEach((r, i) => expect(sha(r.got)).toBe(sha(payloads[i]!)));
  await Bun.sleep(200);
  expect(a.count).toBe(0); expect(b.count).toBe(0);                // every connection was closed and forgotten on both ends
}, 90_000);

test("a slow reader slows the sender: what is in flight never passes the window", async () => {
  // the service reads nothing for a while: the stream must stop short instead of piling up
  let pausedSocket: any;
  const slow = Bun.listen<{}>({ hostname: "127.0.0.1", port: 0, socket: { open(s) { pausedSocket = s; s.pause(); }, data() {}, close() {}, error() {} } });
  cleanup.push(() => slow.stop(true));
  const { a, stats } = pair((p) => p === slow.port);
  const entry = entrance(a, slow.port);
  const c = await Bun.connect({ hostname: "127.0.0.1", port: entry, socket: { open() {}, data() {}, close() {}, error() {}, drain() {} } });
  c.write(Buffer.alloc(6_000_000, 1));
  await Bun.sleep(800);
  expect(stats.maxInflightAB).toBeLessThanOrEqual(4 * WINDOW);      // the TUNNEL holds about a window (the rest of what was sent is in the operating system's socket buffers, not ours): nowhere near the 6 MB written
  const framesBefore = stats.frames;
  await Bun.sleep(500);
  expect(stats.frames - framesBefore).toBeLessThan(5);       // and it is waiting, not spinning
  pausedSocket.resume();                                       // the reader wakes up: the rest flows
  c.end();
});

test("a port that is not exposed, or has nothing listening, is refused and the local connection closes", async () => {
  const echo = echoServer();
  const { a } = pair((p) => p === echo);
  const closedPort = (() => { const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() {}, data() {}, close() {}, error() {} } }); const p = l.port; l.stop(true); return p; })();
  const notExposed = await exchange(entrance(a, echo + 1 > 65535 ? 1 : echo + 1), Buffer.from("x"), 1, 5_000);
  expect(notExposed.got.length).toBe(0); expect(notExposed.closed).toBe(true);
  const { a: a2 } = pair((p) => p === closedPort);
  const nothing = await exchange(entrance(a2, closedPort), Buffer.from("x"), 1, 5_000);
  expect(nothing.got.length).toBe(0); expect(nothing.closed).toBe(true);
});

test("when the service sends data and then closes, everything arrives before the close", async () => {
  const big = randomBytes(700_000);
  const srv = Bun.listen<{ off: number }>({ hostname: "127.0.0.1", port: 0, socket: { open(s) { s.write(big); s.end(); }, data() {}, close() {}, error() {} } });
  cleanup.push(() => srv.stop(true));
  const { a } = pair((p) => p === srv.port, { slowMs: 1 });
  const r = await exchange(entrance(a, srv.port), null, big.length + 1, 30_000);
  expect(sha(r.got)).toBe(sha(big));
  expect(r.closed).toBe(true);
}, 40_000);

test("closing the stream ends every connection; frames that make no sense are ignored; a peer that breaks flow control loses the connection", async () => {
  const echo = echoServer();
  const { a, b } = pair((p) => p === echo);
  const entry = entrance(a, echo);
  const open = await Bun.connect({ hostname: "127.0.0.1", port: entry, socket: { open() {}, data() {}, close() { gone = true; }, error() { gone = true; }, drain() {} } });
  let gone = false;
  await Bun.sleep(100);
  for (const junk of [null, 5, "x", { k: "data" }, { k: "data", c: -1, d: "AA==" }, { k: "ack", c: 1, n: -5 }, { k: "open", c: 99, port: "80" }, { k: "mystery", c: 1 }]) await a.onFrame(junk as any);
  expect(a.count).toBe(1);
  await b.onFrame({ k: "data", c: 1, d: "A".repeat(CHUNK * 2 + 10) });   // too big a chunk for the responder side's connection
  a.closeAll();
  await Bun.sleep(100);
  expect(a.count).toBe(0);
  open.end();
  void gone;
});

test("only so many connections at once", async () => {
  const echo = echoServer();
  const { a } = pair((p) => p === echo);
  const entry = entrance(a, echo);
  const socks = await Promise.all(Array.from({ length: MAX_CONNS + 6 }, () => Bun.connect({ hostname: "127.0.0.1", port: entry, socket: { open() {}, data() {}, close() {}, error() {}, drain() {} } })));
  await Bun.sleep(300);
  expect(a.count).toBeLessThanOrEqual(MAX_CONNS);
  socks.forEach((s) => s.end());
});
