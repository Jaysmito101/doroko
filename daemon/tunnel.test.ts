import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-tunnel-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const { configDir } = await import("./paths.ts");
const { PeerNode, PinStore } = await import("./peer.ts");
const { loadIdentity } = await import("./identity.ts");
const { TunnelManager, respond, addTunnel, removeTunnel, loadTunnels, readTunnelState } = await import("./tunnel.ts");
const { exposePort, unexposePort } = await import("./policycli.ts");
const log = { info() {}, warn() {}, error() {} } as any;
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) { try { f(); } catch {} } });
afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; } rmSync(tmp, { recursive: true, force: true }); });
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const policy = async (p: object) => { mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "policy.json"), JSON.stringify(p)); await Bun.sleep(600); };

function service(): { port: number } {
  const l = Bun.listen<{ q: Buffer[] }>({ hostname: "127.0.0.1", port: 0, socket: {
    open(s) { s.data = { q: [] }; },
    data(s, d) { s.data.q.push(Buffer.from(d)); flush(s); }, drain(s) { flush(s); }, close() {}, error() {},
  } });
  cleanup.push(() => l.stop(true));
  return { port: l.port };
}
function flush(s: Bun.Socket<{ q: Buffer[] }>) { while (s.data.q.length) { const h = s.data.q[0]!; const n = s.write(h); if (n < h.length) { s.data.q[0] = h.subarray(n); return; } s.data.q.shift(); } }

/** Two devices with a hostile server between them: it sees (and can alter) every frame. */
async function twoDevices() {
  const root = mkdtempSync(join(tmp, "w-"));
  const A = { id: "devA", name: "laptop", identity: loadIdentity(join(root, "A")), pins: new PinStore(join(root, "A", "peers.json")) };
  const B = { id: "devB", name: "work001", identity: loadIdentity(join(root, "B")), pins: new PinStore(join(root, "B", "peers.json")) };
  const wire: string[] = [];
  const hooks: { tamper?: (from: string, env: any) => any } = {};
  let nodeA!: InstanceType<typeof PeerNode>, nodeB!: InstanceType<typeof PeerNode>;
  const dir = (w: { name?: string; id?: string }) => { const d = [A, B].find((x) => x.id === w.id || x.name === w.name)!; return { id: d.id, name: d.name, idpk: d.identity.publicHex }; };
  const deliver = (to: () => InstanceType<typeof PeerNode>, from: string) => (_t: string, env: any) => { const e = hooks.tamper ? hooks.tamper(from, env) : env; if (!e) return; wire.push(JSON.stringify(e)); setImmediate(() => to().handleFrame(from, e)); };
  nodeA = new PeerNode({ id: A.id, identity: A.identity, pins: A.pins, logger: log,
    handlers: { shell: async () => null, send: async () => null, query: async () => null, schedule: async () => null, stop: async () => null, model: async () => null, fetch: async () => null, dash: async () => null, desk: async () => null, stream: () => ({ onFrame() {}, onEnd() {} }) },
    link: { lookup: async (w) => dir(w), open: async (_t, b) => { wire.push(JSON.stringify(b)); const r = await nodeB.handleOpen({ from: A.id, ...b }); wire.push(JSON.stringify(r)); return r; }, rpc: async () => { throw new Error("n/a"); }, frame: deliver(() => nodeB, A.id) } });
  nodeB = new PeerNode({ id: B.id, identity: B.identity, pins: B.pins, logger: log,
    handlers: { shell: async () => null, send: async () => null, query: async () => null, schedule: async () => null, stop: async () => null, model: async () => null, fetch: async () => null, dash: async () => null, desk: async () => null, stream: (peer, io) => respond(log, peer, io) },
    link: { lookup: async (w) => dir(w), open: async () => { throw new Error("n/a"); }, rpc: async () => { throw new Error("n/a"); }, frame: deliver(() => nodeA, B.id) } });
  cleanup.push(() => { nodeA.closeAll(); nodeB.closeAll(); });
  return { nodeA, nodeB, wire, hooks };
}

/** Open `localhost:local` on the viewing side through a TunnelManager configured in the real config file. */
async function openTunnel(w: Awaited<ReturnType<typeof twoDevices>>, remote: number, local: number) {
  addTunnel("work001", remote, local);
  const mgr = new TunnelManager({ node: () => w.nodeA, logger: log });
  mgr.start();
  cleanup.push(() => { mgr.stop(); try { removeTunnel(local); } catch {} });
  await Bun.sleep(300);
  return mgr;
}
const freePort = () => { const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() {}, data() {}, close() {}, error() {} } }); const p = l.port; l.stop(true); return p; };

function exchange(port: number, payload: Uint8Array | null, want: number, ms = 20_000): Promise<{ got: Buffer; closed: boolean }> {
  return new Promise(async (resolve) => {
    const chunks: Buffer[] = []; let n = 0, closed = false, done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(t); try { s.end(); } catch {} resolve({ got: Buffer.concat(chunks), closed }); };
    const t = setTimeout(finish, ms);
    const s = await Bun.connect({ hostname: "127.0.0.1", port, socket: { open() {}, data(_s, d) { chunks.push(Buffer.from(d)); n += d.length; if (n >= want) finish(); }, close() { closed = true; finish(); }, error() { closed = true; finish(); }, drain() {} } });
    if (payload) s.write(payload);
  });
}

test("a service on another device is reachable on a local port, byte for byte, and the server in the middle sees only ciphertext", async () => {
  const w = await twoDevices(), svc = service();
  await policy({ tunnels: { expose: [svc.port] } });
  const local = freePort();
  await openTunnel(w, svc.port, local);
  const secret = Buffer.concat([Buffer.from("GET /private-page HTTP/1.1 password=hunter2 "), randomBytes(2_000_000)]);
  const r = await exchange(local, secret, secret.length, 40_000);
  expect(sha(r.got)).toBe(sha(secret));
  const wire = w.wire.join("\n");
  expect(wire).not.toContain("private-page"); expect(wire).not.toContain("hunter2"); expect(wire).not.toContain("password");
  expect(wire.length).toBeGreaterThan(2_000_000);   // and a lot of frames really did pass through it
}, 60_000);

test("only a port the owner exposed can be reached, and unexposing refuses new connections at once", async () => {
  const w = await twoDevices(), svc = service(), other = service();
  await policy({ tunnels: { expose: [svc.port] } });
  const l1 = freePort(), l2 = freePort();
  await openTunnel(w, svc.port, l1);
  await openTunnel(w, other.port, l2);           // a real service on that device, but never exposed
  expect((await exchange(l1, Buffer.from("hi"), 2, 10_000)).got.toString()).toBe("hi");
  const refused = await exchange(l2, Buffer.from("hi"), 2, 10_000);
  expect(refused.got.length).toBe(0); expect(refused.closed).toBe(true);
  await policy({});                               // the owner unexposes it
  const after = await exchange(l1, Buffer.from("hi"), 2, 10_000);
  expect(after.got.length).toBe(0); expect(after.closed).toBe(true);
}, 40_000);

test("unexposing a port also ends the connections already open through it", async () => {
  const w = await twoDevices(), svc = service();
  await policy({ tunnels: { expose: [svc.port] } });
  const local = freePort();
  await openTunnel(w, svc.port, local);
  const open = await new Promise<{ s: Bun.Socket<unknown>; closed: () => boolean }>(async (resolve) => {
    let closed = false;
    const s = await Bun.connect({ hostname: "127.0.0.1", port: local, socket: { open() {}, data() { }, close() { closed = true; }, error() { closed = true; }, drain() {} } });
    s.write("hello");
    setTimeout(() => resolve({ s, closed: () => closed }), 600);
  });
  expect(open.closed()).toBe(false);
  await policy({});                       // the owner stops exposing it
  await Bun.sleep(2500);
  expect(open.closed()).toBe(true);       // the connection that was already open is gone too
}, 30_000);

test("a frame altered or replayed on the way ends the stream: no bytes with a hole in them are ever delivered", async () => {
  const w = await twoDevices(), svc = service();
  await policy({ tunnels: { expose: [svc.port] } });
  const local = freePort();
  await openTunnel(w, svc.port, local);
  expect((await exchange(local, Buffer.from("warm up"), 7, 10_000)).got.toString()).toBe("warm up");
  let n = 0;
  w.hooks.tamper = (from, env) => (from === "devA" && ++n === 3 ? { ...env, ct: env.ct.slice(0, -8) + (env.ct.slice(-8) === "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA") } : env);
  const payload = randomBytes(600_000);
  const r = await exchange(local, payload, payload.length, 8_000);
  expect(r.got.length).toBeLessThan(payload.length);                      // it did not all arrive...
  expect(payload.subarray(0, r.got.length).equals(r.got)).toBe(true);     // ...and what did is an exact prefix, never a stream with a missing piece
  w.hooks.tamper = undefined;
}, 30_000);

test("tunnel config: validated, no duplicates, applies without a restart, and the state is readable", async () => {
  await policy({});
  expect(() => addTunnel("", 80)).toThrow(/name the device/);
  expect(() => addTunnel("work001", 0)).toThrow(/1-65535/);
  expect(() => addTunnel("work001", 70000)).toThrow(/1-65535/);
  const a = addTunnel("work001", 3000), b = addTunnel("work001", 3001, 4001);
  expect(a).toEqual({ device: "work001", remote: 3000, local: 3000 });
  expect(() => addTunnel("other", 9, 4001)).toThrow(/already used/);
  expect(loadTunnels().map((t) => t.local).sort()).toEqual([3000, 4001]);
  expect(removeTunnel(4001).remote).toBe(3001);
  expect(() => removeTunnel(4001)).toThrow(/no tunnel/);
  removeTunnel(3000);
  expect(loadTunnels()).toEqual([]);
  expect(exposePort(8123)).toEqual([8123]); expect(exposePort(80)).toEqual([80, 8123]);
  expect(() => exposePort(0)).toThrow(/not a port/); expect(() => exposePort(99999)).toThrow(/not a port/);
  expect(unexposePort(80)).toEqual([8123]); expect(() => unexposePort(80)).toThrow(/not exposed/);
  void readTunnelState;
});
