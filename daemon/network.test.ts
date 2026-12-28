import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText } from "../shared/account.ts";
import { RelayPipe, type RelayBody, type RelayIn } from "../shared/relay.ts";
import { makeRelay } from "../server/relay.ts";
import { loadIdentity } from "./identity.ts";
import { Mesh } from "./mesh.ts";
import { PeerError, PeerNode, PinStore, type PeerHandlers } from "./peer.ts";
import { inbox, NoPath, Unanswered, type PeerTransport, type Wire } from "./peerrtc.ts";
import { Replica } from "./replica.ts";
import type { Shelf } from "./shelf.ts";

// Several devices of one account, a server between them that can go away, and wires in memory instead of WebRTC (that part has its own tests).
const tmp = mkdtempSync(join(tmpdir(), "doroko-net-")), hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const quiet = { info() {}, warn() {}, error() {} } as any;
const until = async (f: () => boolean, ms = 4000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("not in time: " + f); await Bun.sleep(5); } };

function pair(transport = "Direct WebRTC"): [Wire, Wire] {
  const make = () => ({ heard: inbox(), ends: [] as (() => void)[] }), a = make(), b = make();
  let open = true;
  const close = () => { if (!open) return; open = false; for (const f of [...a.ends, ...b.ends]) f(); };
  const wire = (me: typeof a, far: typeof a): Wire => ({
    get open() { return open; }, transport, close,
    onMessage: me.heard.listen, onClose: (f) => { if (open) me.ends.push(f); else f(); },
    send(m) { if (!open) throw new Error("closed"); const s = JSON.stringify(m); queueMicrotask(() => { if (open) far.heard.deliver(JSON.parse(s)); }); },
  });
  return [wire(a, b), wire(b, a)];
}

/** Stands in for an SDP, which is checked for its shape on the way. */
const sdpOf = (key: string) => `v=0\na=fingerprint:sha-256 AA\na=ice-ufrag:${key}\na=ice-pwd:x\na=setup:actpass\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\n`;
const made: PeerNode[] = [];
afterEach(() => { for (const n of made.splice(0)) n.closeAll(); });

function world(names: string[]) {
  const root = mkdtempSync(join(tmp, "w-")), sk = ed25519.utils.randomSecretKey(), acct = hex(ed25519.getPublicKey(sk));
  const s = { up: true, relayOn: false, direct: true, handshakes: [] as string[], relayed: [] as string[], tamper: undefined as undefined | ((m: RelayIn) => RelayIn) };
  const offers = new Map<string, { answer: (w: Wire) => void }>();
  type Device = { id: string; node: PeerNode; got: any[]; pipes: Map<string, RelayPipe>; identity: ReturnType<typeof loadIdentity>; replica: Replica };
  const devices = new Map<string, Device>();
  const relay = makeRelay({
    on: () => s.relayOn, ownerOf: (id) => devices.has(id) ? "me" : null,
    device: (id) => s.up && devices.has(id) ? { buffered: () => 0, send: (m) => {
      s.relayed.push(JSON.stringify(m));
      const x = s.tamper?.(m) ?? m;
      queueMicrotask(() => { const { t: _, ch, from: __, ...body } = x; devices.get(id)!.pipes.get(ch)?.receive(body as RelayBody); });
    } } : undefined,
  });
  const reach = (id: string) => { const d = devices.get(id); if (!s.up || !d) throw new Error("the server is away"); return d; };
  for (const id of names) {
    const identity = loadIdentity(join(root, id)), pins = new PinStore(join(root, id, "peers.json")), got: any[] = [], pipes = new Map<string, RelayPipe>();
    const body = { v: 1, acct, kind: "device", pk: identity.publicHex, dev: id, label: id, iat: 1 } as const;
    const cred = { ...body, sig: hex(ed25519.sign(new TextEncoder().encode(credText(body)), sk)) };
    const account = () => ({ acct, cred });
    const answer = async (peer: any, op: any) => { got.push({ from: peer.id, op }); return { by: id }; };
    const handlers = new Proxy({ stream: (_p: unknown, io: any) => ({ onFrame: (f: any) => io.send({ echo: f, by: id }), onEnd() {} }) } as unknown as PeerHandlers, { get: (t: any, k) => t[k] ?? answer });
    const transport: PeerTransport = {
      ice: async () => [],
      async offer() {
        const key = crypto.randomUUID(), [mine, theirs] = pair();
        return { sdp: sdpOf(key), cancel() { offers.delete(key); }, async finish() {
          if (!s.direct) throw new NoPath("no path");
          offers.get(key)!.answer(theirs); return mine;
        } };
      },
      async answer(sdp) { return { sdp, wire: new Promise<Wire>((res) => offers.set(/ufrag:(\S+)/.exec(sdp)![1]!, { answer: res })) }; },
      relay: { on: async () => s.up && s.relayOn, open(ch, peer) {
        const p = new RelayPipe(ch, (b) => { if (!s.up) throw new Error("the server is away"); relay.fromDevice(id, peer, ch, b); });
        pipes.set(ch, p);
        return p;
      } },
    };
    const replica = new Replica(join(root, id, "mesh.sqlite"), account, () => {});
    const node = new PeerNode({
      id, identity, pins, handlers, logger: quiet, account, transport, replica,
      link: {
        lookup: async (w) => { const d = reach(w.id ?? w.name!); return { id: d.id, name: d.id, idpk: d.identity.publicHex }; },
        open: async (to, b) => { s.handshakes.push(`${id}>${to}`); return reach(to).node.handleOpen({ from: id, ...b }); },
        rpc: async (to, env) => reach(to).node.handleRpc({ from: id, env }),
        frame() {},
      },
    });
    replica.onChange = () => node.overlay.spread();
    (node.overlay as any).lan.tick = () => {}; // these all share a machine: without this they find each other on the local network
    made.push(node);
    devices.set(id, { id, node, got, pipes, identity, replica });
  }
  const w = { s, devices, relay, node: (id: string) => devices.get(id)!.node, got: (id: string) => devices.get(id)!.got, roster: async () => names.map((id) => ({ id, idpk: devices.get(id)!.identity.publicHex })) };
  return w;
}
const ask = { op: "send", message: "hello", thread: "0123456789abcdef" } as const;

test("one handshake gives both devices a channel: requests and streams go either way", async () => {
  const w = world(["a", "b"]);
  const ab = await w.node("a").connect({ id: "b" });
  await until(() => w.node("b").connected("a"));
  const ba = await w.node("b").connect({ id: "a" });
  expect(await ab.call(ask)).toEqual({ by: "b" });
  expect(await ba.call(ask)).toEqual({ by: "a" });
  expect(w.s.handshakes).toEqual(["a>b"]);
  expect(w.got("a")).toEqual([{ from: "b", op: ask }]);
  // a stream each way over the one channel, at the same time
  const heard: any[] = [], one = ab.openStream({ onFrame: (f) => { heard.push(f); }, onEnd() {} }), two = ba.openStream({ onFrame: (f) => { heard.push(f); }, onEnd() {} });
  await Promise.all([one.send(1), two.send(2), one.send(3), two.send(4)]);
  await until(() => heard.length === 4);
  expect(heard.filter((f) => f.by === "b").map((f) => f.echo)).toEqual([1, 3]);
  expect(heard.filter((f) => f.by === "a").map((f) => f.echo)).toEqual([2, 4]);
  ab.wire!.close();
  await until(() => !w.node("a").connected("b") && !w.node("b").connected("a"));
});

test("two devices that call each other at the same moment settle on one channel, and lose nothing", async () => {
  const w = world(["a", "b"]);
  const [ab, ba] = await Promise.all([w.node("a").connect({ id: "b" }), w.node("b").connect({ id: "a" })]);
  expect(await Promise.all([ab.call(ask), ba.call(ask)])).toEqual([{ by: "b" }, { by: "a" }]);
  await Bun.sleep(30);
  const sid = async (x: string, y: string) => (await w.node(x).connect({ id: y })).sid;
  expect(await sid("a", "b")).toBe(await sid("b", "a"));
});

test("a mesh of five needs one handshake a pair, and keeps going when the server is away", async () => {
  const ids = ["a", "b", "c", "d", "e"], w = world(ids), meshes = ids.map((id) => new Mesh(id, () => w.node(id).overlay.roster(w.roster), w.node(id)));
  for (let i = 0; i < 4; i++) { await Promise.all(meshes.map((m) => m.refresh([]))); await Bun.sleep(40); }
  expect(w.s.handshakes).toHaveLength(10);
  for (const x of ids) for (const y of ids) if (x !== y) expect(w.node(x).connected(y)).toBe(true);
  // the server goes, and so does one channel: the two find each other again through the others
  w.s.up = false;
  (await w.node("a").connect({ id: "b" })).wire!.close();
  await until(() => !w.node("a").connected("b"));
  const again = await w.node("a").connect({ id: "b" });
  expect(again.signaling).toBe("Mesh");
  expect(again.straight).toBe(true);
  expect(await again.call(ask)).toEqual({ by: "b" });
  expect(w.s.handshakes).toHaveLength(10);
});

test("a change on one device reaches the ones two hops away at once", async () => {
  const w = world(["a", "b", "c"]);
  const shelves = new Map<string, Record<string, number>>([["a", {}], ["b", {}], ["c", { x: 3 }]]);
  for (const [id, mine] of shelves) w.node(id).overlay.shelf = { // the larger number wins: merges the same in any order
    have: () => Object.fromEntries(Object.entries(mine).map(([k, v]) => [k, String(v)])), get: (k) => mine[k], put: (k, v) => { mine[k] = Math.max(mine[k] ?? 0, Number(v)); },
  } satisfies Shelf;
  await w.node("a").connect({ id: "b" }); await w.node("b").connect({ id: "c" });
  await until(() => w.node("c").overlay.reach().includes("a"));
  const named = () => w.devices.get("c")!.replica.settings([]).some((m) => m.name === "kitchen"), arrived = Promise.withResolvers<void>();
  w.devices.get("c")!.replica.onChange = () => { if (named()) arrived.resolve(); };
  const from = Date.now();
  w.devices.get("a")!.replica.settings(["name", "a", "kitchen"]);
  shelves.get("a")!.x = 7; w.node("a").overlay.spread();
  await arrived.promise;
  await until(() => shelves.get("c")!.x === 7);
  shelves.get("c")!.y = 1; w.node("c").overlay.spread(); // nothing else is said: this alone has to carry it back
  await until(() => shelves.get("a")!.y === 1);
  expect(Date.now() - from).toBeLessThan(4000); // it used to wait for a 20 second round at every hop
});

test("without a path, the server relay carries the channel only when it is on, and sees nothing of what is in it", async () => {
  const w = world(["a", "b"]);
  w.s.direct = false;
  await expect(w.node("a").connect({ id: "b" })).rejects.toThrow(/no path/);
  w.s.relayOn = true;
  const ch = await w.node("a").connect({ id: "b" });
  expect(ch.wire!.transport).toBe("Server relay");
  expect(await ch.call(ask)).toEqual({ by: "b" });
  await until(() => w.node("b").connected("a"));
  expect(await (await w.node("b").connect({ id: "a" })).call(ask)).toEqual({ by: "a" });
  w.devices.get("a")!.replica.settings(["name", "a", "bedside table"]);
  for (let i = 0; i < 40 && !w.devices.get("b")!.replica.settings([]).some((m) => m.name === "bedside table"); i++) await Bun.sleep(50);
  expect(w.devices.get("b")!.replica.settings([]).some((m) => m.name === "bedside table")).toBe(true); // settings travel on it too
  const big = "x".repeat(280_000);
  w.node("b").opts.handlers.send = async () => big;
  for (const r of await Promise.all(Array.from({ length: 8 }, () => ch.call(ask)))) expect(r).toBe(big); // together much more than the window
  const all = w.s.relayed.map((m) => JSON.parse(m).d as string | undefined).filter((d): d is string => !!d).map((d) => atob(d.slice(1))).join("");
  for (const secret of ["hello", "bedside", "xxxxxxxxxxxxxxxx", "replica1", '"mesh"', '"k":"q"', '"env":']) expect(all).not.toContain(secret);
  // once a path exists it moves there
  w.s.direct = true;
  expect(w.node("a").roundabout("b")).toBe(true);
  await w.node("a").connect({ id: "b" }, true);
  expect(w.node("a").roundabout("b")).toBe(false);
});

test("a relay that changes, repeats or drops frames ends the channel instead of feeding it", async () => {
  for (const how of ["change", "repeat"] as const) {
    const w = world(["a", "b"]);
    w.s.direct = false; w.s.relayOn = true;
    const ch = await w.node("a").connect({ id: "b" });
    await ch.call(ask);
    let last: RelayIn | undefined;
    w.s.tamper = (m) => {
      if (!("d" in m)) return m;
      if (how === "repeat") { const was = last; last = m; return was ?? m; }
      const b = [...m.d]; b[b.length - 9] = b[b.length - 9] === "A" ? "B" : "A"; return { ...m, d: b.join("") };
    };
    ch.wire!.send({ k: "p", id: 1 }); ch.wire!.send({ k: "p", id: 2 }); ch.wire!.send({ k: "p", id: 3 });
    await until(() => !ch.wire!.open);
    expect(w.got("b")).toHaveLength(1);
  }
});

test("a dead wire is found by asking, not by waiting for missed pings", async () => {
  const w = world(["a", "b"]);
  const ch = await w.node("a").connect({ id: "b" });
  await ch.call(ask);
  ch.probe(100); await Bun.sleep(160);
  expect(ch.closed).toBe(false); // it answered
  ch.wire!.send = () => {}; // the network took it, and says nothing
  ch.probe(100); await Bun.sleep(160);
  expect(ch.closed).toBe(true);
});

test("changing settings for years does not fill their history", () => {
  const w = world(["a"]), r = w.devices.get("a")!.replica;
  r.settings(["name", "a", "start"]);
  const before = r.snapshot().update.length;
  for (let i = 0; i < 100; i++) r.settings([i % 2 ? "name" : "group", "a", "label " + i]);
  expect(r.snapshot().update.length - before).toBeLessThan(100 * 40); // each edit used to add a new author for good, about 72
});

test("the device with the lower id dials; the other steps in when that leads nowhere, and failures back off", async () => {
  let now = 0, up = false, calls: string[] = [];
  const peer = (id: string) => ({ maintain() {}, connected: () => up, async connect() { calls.push(id); throw new Error("no"); } });
  const list = async () => ["a", "b"].map((id) => ({ id, idpk: (id === "a" ? "1" : "2").repeat(64) }));
  const a = new Mesh("a", list, peer("a"), () => {}, () => now), b = new Mesh("b", list, peer("b"), () => {}, () => now);
  const round = async () => { await a.refresh([]); await b.refresh([]); await Bun.sleep(1); };
  await round(); expect(calls).toEqual(["a"]);
  now += 5_000; await round(); expect(calls).toEqual(["a"]);
  now += 6_000; await round(); expect(calls).toEqual(["a", "a"]);
  now += 20_000; await round(); expect(calls).toEqual(["a", "a", "a", "b"]);
  now += 1_000; a.reset(); await round(); expect(calls).toHaveLength(5); // the server came back: no waiting
  up = true; now += 600_000; await round(); expect(calls).toHaveLength(5);
});

test("a device met without the server's help is remembered by its name once the server tells it, for the same key only", async () => {
  const w = world(["a", "b"]);
  await w.node("a").connect({ id: "b" });
  const known = () => w.node("a").opts.pins.list().find((p) => p.id === "b")!.name, idpk = w.devices.get("b")!.identity.publicHex;
  expect(known()).toBe("b");
  await w.node("a").overlay.roster(async () => [{ id: "b", idpk: "0".repeat(64), name: "someone else" }]);
  expect(known()).toBe("b");
  await w.node("a").overlay.roster(async () => [{ id: "b", idpk, name: "kitchen" }]);
  expect(known()).toBe("kitchen");
});

test("a command takes the name a device was given in the shared settings, without the server; questions still say its own", async () => {
  const w = world(["a", "b", "c"]);
  await w.node("a").connect({ id: "b" }); await w.node("b").connect({ id: "c" });
  await until(() => w.node("a").overlay.reach().includes("c"));
  w.devices.get("b")!.replica.settings(["name", "c", "attic"]);
  await until(() => w.devices.get("a")!.replica.settings([]).some((m) => m.name === "attic"));
  w.s.up = false;
  const ch = await w.node("a").connect({ name: "Attic" });
  expect(ch.contact.id).toBe("c");
  expect(ch.contact.name).toBe("c");
  await expect(w.node("a").connect({ name: "cellar" })).rejects.toThrow();
});

test("a way that nobody answered on never hides why another one failed, and a device out of reach is worth waiting for", async () => {
  const { ask: askPeer } = await import("./bridge/capabilities/peerutil.ts"), w = world(["a", "b", "c"]), a = w.node("a"), link = (a as any).opts.link;
  const c = { id: "c", idpk: w.devices.get("c")!.identity.publicHex, name: "c" };
  a.overlay.find = () => ({ info: c, lan: false, route: { ...c, path: ["b", "c"] } }); // a route it was told of, through a device that is gone
  const said = async () => { (a as any).backoff.clear(); return a.connect({ id: "c" }).then(() => undefined, (e: Error) => e); };
  const status = (e: unknown) => askPeer({ call: async () => { throw e; } } as any, ask as any).catch((x) => x.status);
  link.open = async () => { throw new Error("c is offline"); };
  const offline = await said(); expect(offline?.message).toBe("c is offline"); expect(await status(offline)).toBe(503);
  link.open = async () => { throw new PeerError("the encryption key is not the one this device remembers"); }; // a warning above all
  const changed = await said(); expect(changed?.message).toContain("encryption key"); expect(await status(changed)).toBe(400);
  link.open = async () => { throw new Unanswered("the other device did not answer"); };
  const silent = await said(); expect(silent?.message).toBe("the other device did not answer through the mesh"); expect(await status(silent)).toBe(503);
});
