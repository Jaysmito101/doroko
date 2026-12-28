import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PeerNode, PinStore, type PeerHandlers, type PeerInfo, type PeerLink } from "./peer.ts";
import { fingerprint, loadIdentity, verifySignature } from "./identity.ts";

const log = { info() {}, warn() {}, error() {} } as any;
const tmp = mkdtempSync(join(tmpdir(), "doroko-peer-"));
const mk = (root: string, id: string, name: string) => ({ id, name, identity: loadIdentity(join(root, id)), pins: new PinStore(join(root, id, "peers.json")) });

/** Two devices and a server between them that sees (and can change) everything that passes. */
function world(acct?: { a: () => any; b: () => any }) {
  const root = mkdtempSync(join(tmp, "w-")); // its own folder: what one test remembers must not leak into the next
  const A = mk(root, "devA", "laptop"), B = mk(root, "devB", "work001");
  const seen: string[] = [];
  const hooks: { open?: (b: any) => any; rpcIn?: (e: any) => any; rpcOut?: (e: any) => any; lookup?: (w: any, real: PeerInfo) => PeerInfo } = {};
  const dir = (who: { name?: string; id?: string }): PeerInfo => {
    const d = [A, B].find((x) => x.id === who.id || x.name.toLowerCase() === who.name?.toLowerCase());
    if (!d) throw new Error("no such device");
    const real = { id: d.id, name: d.name, idpk: d.identity.publicHex };
    return hooks.lookup ? hooks.lookup(who, real) : real;
  };
  const calls: any[] = [];
  const handlers: PeerHandlers = {
    stream: () => ({ onFrame() {}, onEnd() {} }),
    query: async () => null, schedule: async () => null, stop: async () => null, model: async () => null, fetch: async () => null, dash: async () => null, desk: async () => null,
    shell: async (peer, op) => { calls.push({ peer, op }); return op.dry ? { ok: true } : { exitCode: 0, stdout: "battery 87%" }; },
    send: async (peer, op) => { calls.push({ peer, op }); return { queued: true }; },
  };
  let nodeB!: PeerNode;
  const linkA: PeerLink = {
    lookup: async (w) => dir(w),
    open: async (_to, body) => { const b = hooks.open ? hooks.open(body) : body; seen.push(JSON.stringify(b)); const r = await nodeB.handleOpen({ from: A.id, ...b }); seen.push(JSON.stringify(r)); return r; },
    rpc: async (_to, env) => { const e = hooks.rpcIn ? hooks.rpcIn(env) : env; seen.push(JSON.stringify(e)); const r = await nodeB.handleRpc({ from: A.id, env: e }); seen.push(JSON.stringify(r)); return hooks.rpcOut ? hooks.rpcOut(r) : r; },
    frame: () => {},
  };
  const linkB: PeerLink = { lookup: async (w) => dir(w), open: async () => { throw new Error("n/a"); }, rpc: async () => { throw new Error("n/a"); }, frame: () => {} };
  const nodeA = new PeerNode({ id: A.id, identity: A.identity, pins: A.pins, link: linkA, handlers, logger: log, ...(acct ? { account: acct.a } : {}) });
  nodeB = new PeerNode({ id: B.id, identity: B.identity, pins: B.pins, link: linkB, handlers, logger: log, ...(acct ? { account: acct.b } : {}) });
  return { A, B, nodeA, nodeB, seen, hooks, calls };
}

describe("identity", () => {
  test("a key is made once, signs, and a signature only verifies for that key and message", () => {
    const id = loadIdentity(join(tmp, "id1")), again = loadIdentity(join(tmp, "id1")), other = loadIdentity(join(tmp, "id2"));
    expect(again.publicHex).toBe(id.publicHex);
    const msg = new TextEncoder().encode("hello"), sig = id.sign(msg);
    expect(verifySignature(id.publicHex, msg, sig)).toBe(true);
    expect(verifySignature(other.publicHex, msg, sig)).toBe(false);
    expect(verifySignature(id.publicHex, new TextEncoder().encode("hellp"), sig)).toBe(false);
    expect(fingerprint(id.publicHex)).toMatch(/^([0-9A-F]{4} ){9}[0-9A-F]{4}$/);
  });
});

describe("remembered keys", () => {
  test("a change made by another process (the CLI) is picked up by the running daemon", () => {
    const file = join(mkdtempSync(join(tmp, "pins-")), "peers.json");
    const daemon = new PinStore(file), cli = new PinStore(file);
    daemon.pin("devB", "work001", "a".repeat(64));
    expect(cli.list().map((p) => p.name)).toEqual(["work001"]);
    expect(cli.forget("WORK001")).toBe(1);
    expect(daemon.check("devB", "a".repeat(64))).toBe("new"); // the daemon sees the forgetting without a restart
    cli.pin("devB", "work001", "c".repeat(64));
    expect(daemon.check("devB", "a".repeat(64))).toBe("changed");
    expect(daemon.check("devB", "c".repeat(64))).toBe("same");
  });
});

describe("the encrypted channel", () => {
  let w: ReturnType<typeof world>;
  beforeEach(() => { w = world(); });

  test("works end to end, and the server in the middle sees no command, message or output", async () => {
    const ch = await w.nodeA.connect({ name: "WORK001" });
    expect(ch.contact).toMatchObject({ id: "devB", name: "work001", firstContact: true });
    const r: any = await ch.call({ op: "shell", command: "(Get-CimInstance Win32_Battery).EstimatedChargeRemaining", timeout: 30 });
    expect(r.stdout).toBe("battery 87%");
    await ch.call({ op: "send", message: "please check the migration", thread: "0123456789abcdef" });
    expect(w.calls.map((c) => c.op.op)).toEqual(["shell", "send"]);
    expect(w.calls[0].peer).toEqual({ id: "devA", name: "laptop" });
    const wire = w.seen.join("\n");
    for (const secret of ["Win32_Battery", "battery 87%", "migration", "shell", "0123456789abcdef"]) expect(wire).not.toContain(secret);
  });

  test("the first contact is flagged until it is remembered; a remembered device is not 'first' again", async () => {
    const ch = await w.nodeA.connect({ name: "work001" });
    expect(ch.contact.firstContact).toBe(true);
    expect(w.A.pins.list()).toEqual([]);          // nothing remembered before the person agreed
    ch.commit();
    expect(w.A.pins.list().map((p) => p.name)).toEqual(["work001"]);
    expect((await w.nodeA.connect({ name: "work001" })).contact.firstContact).toBe(false);
    expect(w.B.pins.list().map((p) => p.name)).toEqual(["laptop"]); // the receiver remembered the sender when it opened
  });

  test("a server that swaps the other device's key is caught: nothing is sent", async () => {
    const evil = loadIdentity(join(tmp, "evil"));
    w.hooks.lookup = (_w, real) => (real.id === "devB" ? { ...real, idpk: evil.publicHex } : real);
    await expect(w.nodeA.connect({ name: "work001" })).rejects.toThrow(/not signed by its key|altered/);
    expect(w.calls).toEqual([]);
  });

  test("a server that answers the handshake itself (man in the middle) is caught", async () => {
    // the attacker plays device B: it is not B, so it cannot sign as B
    const evil = loadIdentity(join(tmp, "evil2"));
    const evilNode = new PeerNode({ id: "devB", identity: evil, pins: new PinStore(join(tmp, "evil2", "peers.json")), handlers: { shell: async () => "pwned", send: async () => "pwned", query: async () => "pwned", schedule: async () => "pwned", stop: async () => "pwned", model: async () => "pwned", fetch: async () => "pwned", dash: async () => null, desk: async () => null, stream: () => ({ onFrame() {}, onEnd() {} }) }, logger: log,
      link: { lookup: async () => ({ id: "devA", name: "laptop", idpk: w.A.identity.publicHex }), open: async () => { throw new Error("n/a"); }, rpc: async () => { throw new Error("n/a"); }, frame: () => {} } });
    (w.nodeA as any).opts.link.open = async (_to: string, body: any) => evilNode.handleOpen({ from: "devA", ...body });
    await expect(w.nodeA.connect({ name: "work001" })).rejects.toThrow(/not signed by its key/);
  });

  test("a forged request 'from' another device is refused: the signature has to be that device's", async () => {
    const evil = loadIdentity(join(tmp, "evil3"));
    const hs = (await import("../shared/pqc.ts")).initiateKeyExchange();
    const sig = evil.sign(new TextEncoder().encode(`doroko-peer-v1|open|devA|devB|${hs.offer.mlkemPk}|${hs.offer.x25519Pk}|${hs.offer.nonce}`));
    await expect(w.nodeB.handleOpen({ from: "devA", offer: hs.offer, sig })).rejects.toThrow(/bad signature/);
    // and a good signature for a DIFFERENT destination does not work here
    const real = w.A.identity.sign(new TextEncoder().encode(`doroko-peer-v1|open|devA|devOther|${hs.offer.mlkemPk}|${hs.offer.x25519Pk}|${hs.offer.nonce}`));
    await expect(w.nodeB.handleOpen({ from: "devA", offer: hs.offer, sig: real })).rejects.toThrow(/bad signature/);
  });

  test("an altered request, an altered reply and a replayed request are all refused", async () => {
    const ch = await w.nodeA.connect({ name: "work001" });
    w.hooks.rpcIn = (e) => ({ ...e, ct: e.ct.slice(0, -8) + (e.ct.slice(-8) === "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA") });
    await expect(ch.call({ op: "shell", command: "ls", timeout: 5 })).rejects.toThrow();
    w.hooks.rpcIn = undefined;
    w.hooks.rpcOut = (e) => ({ ...e, ct: e.ct.slice(0, -8) + (e.ct.slice(-8) === "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA") });
    await expect(ch.call({ op: "shell", command: "ls", timeout: 5 })).rejects.toThrow(/could not decrypt/);
    w.hooks.rpcOut = undefined;
    let captured: any;
    w.hooks.rpcIn = (e) => { captured = e; return e; };
    await ch.call({ op: "shell", command: "ls", timeout: 5 });
    await expect(w.nodeB.handleRpc({ from: "devA", env: captured })).rejects.toThrow(/replayed/);
  });

  test("a channel belongs to the device that opened it, expires, and must exist", async () => {
    const ch = await w.nodeA.connect({ name: "work001" });
    let captured: any;
    w.hooks.rpcIn = (e) => { captured = e; return e; };
    await ch.call({ op: "shell", command: "ls", timeout: 5 });
    await expect(w.nodeB.handleRpc({ from: "devC", env: captured })).rejects.toThrow(/belongs to another device/);
    await expect(w.nodeB.handleRpc({ from: "devA", env: { ...captured, sid: "ffffffffffffffff" } })).rejects.toThrow(/unknown or expired/);
    for (const e of (w.nodeB as any).sessions.values()) e.at = Date.now() - 10 * 60_000;
    await expect(ch.call({ op: "shell", command: "ls", timeout: 5 })).rejects.toThrow(/unknown or expired/);
  });

  test("a changed key is refused by both sides until it is forgotten on purpose", async () => {
    (await w.nodeA.connect({ name: "work001" })).commit();
    const evil = loadIdentity(join(tmp, "evil4"));
    w.hooks.lookup = (_w, real) => (real.id === "devB" ? { ...real, idpk: evil.publicHex } : real);
    await expect(w.nodeA.connect({ name: "work001" })).rejects.toThrow(/not the one this device remembers/);
    w.hooks.lookup = (_w, real) => (real.id === "devA" ? { ...real, idpk: evil.publicHex } : real);
    const hs = (await import("../shared/pqc.ts")).initiateKeyExchange();
    await expect(w.nodeB.handleOpen({ from: "devA", offer: hs.offer, sig: "0".repeat(128) })).rejects.toThrow(/does not remember|not the one/);
    w.hooks.lookup = undefined;
    expect(w.A.pins.forget("WORK001")).toBe(1);
    expect((await w.nodeA.connect({ name: "work001" })).contact.firstContact).toBe(true);
  });

  test("the receiver validates after decrypting: nonsense is refused (encrypted), limits apply per hour, and a handler error comes back encrypted", async () => {
    const ch = await w.nodeA.connect({ name: "work001" });
    await expect(ch.call({ op: "shell", command: "x".repeat(1300), timeout: 5 } as any)).rejects.toThrow(/invalid request/);
    await expect(ch.call({ op: "rm", path: "/" } as any)).rejects.toThrow(/invalid request/);
    await expect(ch.call({ op: "send", message: "hi", thread: "zz" } as any)).rejects.toThrow(/invalid request/);
    let ok = 0, limited = 0;
    for (let n = 0; n < 24; n++) { try { await ch.call({ op: "send", message: "ping " + n, ws: "w1", agent: "codex" }); ok++; } catch (e) { if (/too many messages/.test((e as Error).message)) limited++; } }
    expect(ok).toBe(20); expect(limited).toBe(4);
    for (let n = 0; n < 5; n++) await ch.call({ op: "shell", command: "echo", timeout: 5, dry: true }); // dry runs are not counted
    (w.nodeB as any).opts.handlers.shell = async () => { throw new Error("agents on your other devices may not run commands here"); };
    await expect(ch.call({ op: "shell", command: "ls", timeout: 5 })).rejects.toThrow(/may not run commands here/);
    expect(w.seen.join("\n")).not.toContain("may not run commands");
  });
});

describe("account keys between devices", () => {
  const { ed25519 } = require("@noble/curves/ed25519.js");
  const { credText } = require("../shared/account.ts");
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  const rootKey = () => { const sk = ed25519.utils.randomSecretKey(); return { pk: hex(ed25519.getPublicKey(sk)), sign: (t: string) => hex(ed25519.sign(new TextEncoder().encode(t), sk)) }; };
  const cred = (r: any, pk: string, dev: string) => { const b = { v: 1, acct: r.pk, kind: "device", pk, dev, label: dev, iat: 1 } as const; return { ...b, sig: r.sign(credText(b)) }; };
  const state = (r: any, w: () => any, who: "A" | "B") => () => { const d = w()[who]; return { acct: r.pk, cred: cred(r, d.identity.publicHex, d.id) }; };

  test("under a post-quantum root both devices must also sign with the post-quantum key their credential names", async () => {
    const { newPqSeed, pqSigner } = require("../shared/pqsig.ts");
    const { credPqText, pqRootText } = require("../shared/account.ts");
    const root = rootKey(), pq = pqSigner(newPqSeed());
    const pqRoot = { v: 1, acct: root.pk, pk: pq.pk, sig: root.sign(pqRootText({ acct: root.pk, pk: pq.pk })) };
    let w: ReturnType<typeof world>;
    const full = (who: "A" | "B") => () => { const s = state(root, () => w, who)(), pk = w[who].identity.pq.pk; return { ...s, pqRoot, cred: { ...s.cred, pq: { pk, sig: pq.sign(credPqText(s.cred, pk)) } } }; };
    w = world({ a: full("A"), b: full("B") });
    expect((await (await w.nodeA.connect({ name: "work001" })).call<any>({ op: "shell", command: "x", timeout: 5 })).exitCode).toBe(0);
    for (const spoil of [(b: any) => ({ ...b, pq: undefined }), (b: any) => ({ ...b, pq: w.B.identity.pq.sign("other") }), (b: any) => ({ ...b, cred: { ...b.cred, pq: undefined } })]) {
      w = world({ a: full("A"), b: full("B") });
      w.hooks.open = spoil;
      await expect(w.nodeA.connect({ name: "work001" })).rejects.toThrow(/not authorized/);
    }
    w = world({ a: full("A"), b: () => state(root, () => w, "B")() }); // B answers with Ed25519 alone
    await expect(w.nodeA.connect({ name: "work001" })).rejects.toThrow(/not authorized/);
  });

  test("a warm WebRTC channel carries RPCs without discovery and closes on revocation", async () => {
    const { webrtcTransport } = await import("./peerrtc.ts");
    const root = rootKey();
    let w: ReturnType<typeof world>;
    const revoked: string[] = [];
    w = world({ a: () => ({ ...state(root, () => w, "A")(), revoked: { revoked } }), b: () => state(root, () => w, "B")() });
    const { nodeA, nodeB, B, hooks } = w;
    nodeA.opts.transport = webrtcTransport(async () => []);
    nodeB.opts.transport = webrtcTransport(async () => []);
    try {
      nodeA.maintain([B.id]);
      const ch = await nodeA.connect({ id: B.id });
      hooks.lookup = () => { throw Error("offline"); };
      expect(await nodeA.connect({ name: B.name })).toBe(ch);
      await ch.call({ op: "send", message: "mesh test", thread: "0123456789abcdef" });
      expect(w.calls).toHaveLength(1);
      expect(nodeA.network()[0]?.ms).toBeNumber();
      expect(nodeA.network()[0]?.signaling).toBe("Server");
      revoked.push(B.identity.publicHex);
      nodeA.checkAuthorization();
      expect(nodeA.connected(B.id)).toBe(false);
      expect(nodeA.network()).toEqual([]);
    } finally {
      nodeA.closeAll();
      nodeB.closeAll();
    }
  }, 45000);

  test("a third daemon forwards sealed traffic when rendezvous and direct dialing fail", async () => {
    const { webrtcTransport } = await import("./peerrtc.ts");
    const root = rootKey();
    let w: ReturnType<typeof world>;
    w = world({ a: () => state(root, () => w, "A")(), b: () => state(root, () => w, "B")() });
    const { nodeA, nodeB, B, hooks } = w;
    const C = mk(mkdtempSync(join(tmp, "relay-")), "devC", "remote");
    const transport = webrtcTransport(async () => []);
    const nodeC = new PeerNode({ ...nodeB.opts, ...C, transport,
      account: () => ({ acct: root.pk, cred: cred(root, C.identity.publicHex, C.id) }) });
    nodeA.opts.transport = nodeB.opts.transport = transport;
    try {
      await nodeA.connect({ id: B.id });
      nodeB.opts.link = {
        ...nodeB.link,
        lookup: async () => ({ id: C.id, name: C.name, idpk: C.identity.publicHex }),
        open: async (_, body) => nodeC.handleOpen({ ...body, from: B.id }),
        rpc: async (_, env) => nodeC.handleRpc({ from: B.id, env }),
      };
      const bc = await nodeB.connect({ id: C.id });
      await Bun.sleep(1100);
      nodeB.overlay.advertise();
      await Bun.sleep(100);
      expect(nodeA.overlay.find({ id: C.id })?.route?.path).toEqual([B.id, C.id]);
      const forwarded: string[] = [];
      const send = bc.wire!.send;
      bc.wire!.send = msg => { forwarded.push(JSON.stringify(msg)); send(msg); };
      hooks.lookup = () => { throw Error("offline"); };
      nodeA.opts.transport = { ...transport, offer: async () => { throw Error("direct blocked"); } };
      const ac = await nodeA.connect({ id: C.id });
      expect(nodeA.network().find(l => l.id === C.id)?.via).toEqual([B.id]);
      await ac.call({ op: "send", message: "private payload", thread: "0123456789abcdef" });
      expect(w.calls[0].peer.id).toBe(w.A.id);
      expect(forwarded.join("")).toContain('"kind":"data"');
      expect(forwarded.join("")).not.toContain("private payload");
      bc.wire!.close();
      await Bun.sleep(150);
      expect(nodeA.connected(C.id)).toBe(false);
      expect(nodeA.network().some(l => l.id === C.id)).toBe(false);
    } finally {
      nodeA.closeAll(); nodeB.closeAll(); nodeC.closeAll();
    }
  }, 45000);

  test("LAN beacons reconnect cached peers with the server offline", async () => {
    const { webrtcTransport } = await import("./peerrtc.ts");
    const root = rootKey();
    let w: ReturnType<typeof world>;
    w = world({ a: () => state(root, () => w, "A")(), b: () => state(root, () => w, "B")() });
    const { nodeA, nodeB, A, B, hooks } = w;
    A.pins.pin(B.id, B.name, B.identity.publicHex);
    B.pins.pin(A.id, A.name, A.identity.publicHex);
    nodeA.opts.transport = nodeB.opts.transport = webrtcTransport(async () => []);
    const offline = async () => { throw Error("offline"); };
    hooks.lookup = () => { throw Error("offline"); };
    try {
      for (let i = 0; i < 3; i++) {
        await Promise.all([nodeA.overlay.roster(offline), nodeB.overlay.roster(offline)]);
        await Bun.sleep(200);
      }
      expect(nodeA.overlay.find({ id: B.id })?.lan).toBe(true);
      const ch = await nodeA.connect({ name: B.name });
      expect(nodeA.network()[0]?.signaling).toBe("LAN");
      await ch.call({ op: "send", message: "local", thread: "0123456789abcdef" });
      expect(w.calls).toHaveLength(1);
    } finally { nodeA.closeAll(); nodeB.closeAll(); }
  }, 45000);

  test("two devices of the same account connect; another account's, or an unauthorized one, cannot", async () => {
    const root = rootKey(), other = rootKey();
    let w: any;
    w = world({ a: () => state(root, () => w, "A")(), b: () => state(root, () => w, "B")() });
    const ch = await w.nodeA.connect({ name: "work001" });
    await ch.call({ op: "send", message: "please check the migration", thread: "0123456789abcdef" });

    let w2: any;
    w2 = world({ a: () => state(root, () => w2, "A")(), b: () => state(other, () => w2, "B")() });
    await expect(w2.nodeA.connect({ name: "work001" })).rejects.toThrow();

    let w3: any;
    w3 = world({ a: () => state(root, () => w3, "A")(), b: () => null });
    await expect(w3.nodeA.connect({ name: "work001" })).rejects.toThrow(/not authorized/);
  });
});
