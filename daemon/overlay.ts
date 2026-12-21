import { summarize, difference, type Summary } from "./replica.ts";
import { acceptSignal } from "./peersignal.ts";
import type { PeerInfo, PeerLink, PeerNode } from "./peer.ts";
import type { Wire } from "./peerrtc.ts";
import type { Roster } from "./mesh.ts";
import { Lan } from "./peerlan.ts";

type Route = PeerInfo & { path: string[] };
type Edge = { sent?: Summary; summary?: Summary; revokedSeq?: number; wire: Wire; peer: PeerInfo; root: string; routes: Route[]; updated: number };
type Packet = { k: "mesh"; path: string[]; token: string; kind: "open" | "rpc" | "reply" | "data"; body: unknown };
const validId = (s: unknown): s is string => typeof s === "string" && /^[\w-]{1,32}$/.test(s);
const validPath = (p: unknown): p is string[] => Array.isArray(p) && p.length >= 1 && p.length <= 8 && p.every(validId) && new Set(p).size === p.length;

// Only physical WebRTC links participate in discovery. A routed channel never advertises itself.
export class Overlay {
  private edges = new Set<Edge>();
  private pending = new Map<string, { path: string[]; finish(value?: unknown): void }>();
  private circuits = new Map<string, { path: string[]; deliver(value: unknown): void; close(): void }>();
  private lan: Lan;
  private members: PeerInfo[] = [];
  private server: Roster = [];
  constructor(private node: PeerNode) {
    this.lan = new Lan(node, () => this.known());
  }
  private known(): PeerInfo[] {
    const pins = this.node.opts.pins.list();
    const peers = new Map(pins.map(p => [p.id, p]));
    return [...pins, ...this.members.filter(p => !peers.has(p.id) && p.id !== this.node.opts.id), ...this.server.filter(p => peers.get(p.id)?.idpk !== p.idpk).map(p => ({ ...p, name: p.id }))].slice(0, 400);
  }
  private allowed(edge: Edge) {
    const a = this.node.opts.account?.();
    return edge.wire.open && a && a.acct === edge.root && !a.revoked?.revoked.includes(edge.peer.idpk) && !a.revoked?.revoked.includes(a.cred.pk);
  }
  attach(peer: PeerInfo, wire: Wire, root: string) {
    const edge: Edge = { peer, wire, root, routes: [], updated: 0 };
    this.edges.add(edge);
    wire.onClose(() => {
      this.edges.delete(edge);
      if ([...this.edges].some(e => e.peer.id === peer.id && this.allowed(e))) return;
      for (const c of this.circuits.values()) if (c.path[1] === peer.id) c.close();
      for (const p of this.pending.values()) if (p.path[1] === peer.id) p.finish();
      this.advertise();
    });
    wire.onMessage(m => {
      if (!this.allowed(edge)) return;
      const sync = m as { k?: string; root?: string; revoked?: unknown; snapshot?: unknown; summary?: Summary };
      if (sync?.k === "replica1" && sync.root === root) {
        try {
          if (sync.revoked) this.node.opts.replica?.acceptRevocations(sync.revoked);
          const summary = sync.summary;
          if (summary && typeof summary.vector === "string" && summary.vector.length <= 262144 &&
              typeof summary.history === "string" && summary.history.length === 64 &&
              typeof summary.members === "string" && summary.members.length === 64) edge.summary = summary;
          if (sync.snapshot && this.allowed(edge)) this.node.opts.replica?.merge(sync.snapshot);
        } catch { this.node.opts.logger.warn("Rejected mesh replica update"); }
        return;
      }
      const x = m as Partial<Packet> & { routes?: Route[] };
      if (x?.k !== "mesh") return;
      if (Array.isArray(x.routes)) {
        if (x.routes.length > 200) return;
        edge.updated = Date.now();
        edge.routes = x.routes.filter(r => validPath(r?.path) && r.path.length <= 6 && !r.path.includes(this.node.opts.id)
          && !r.path.includes(peer.id) && r.path.at(-1) === r.id && typeof r.idpk === "string" && /^[a-f0-9]{64}$/.test(r.idpk))
          .map(r => ({ id: r.id, idpk: r.idpk, name: r.id, path: [peer.id, ...r.path] }));
        for (const c of this.circuits.values()) {
          if (c.path.length > 2 && c.path[1] === peer.id && !edge.routes.some(r => r.id === c.path.at(-1))) c.close();
        }
      } else this.receive(edge, x as Packet);
    });
    this.advertise();
    this.sync([edge]);
  }
  private sync(edges: Iterable<Edge>) {
    const { replica, account, logger } = this.node.opts;
    const a = account?.();
    if (!replica || !a) return;
    let snapshot, summary;
    for (const e of edges) {
      if (!this.allowed(e)) continue;
      try {
        if (a.revoked && e.revokedSeq !== a.revoked.seq) {
          e.wire.send({ k: "replica1", root: a.acct, revoked: a.revoked });
          e.revokedSeq = a.revoked.seq;
        }
        snapshot ??= replica.snapshot();
        summary ??= summarize(snapshot);
        const delta = difference(snapshot, summary, e.summary);
        if (!delta && e.sent?.history === summary.history && e.sent.members === summary.members) continue;
        e.wire.send({ k: "replica1", root: a.acct, summary, snapshot: delta });
        e.sent = summary;
      } catch { e.summary = undefined; logger.warn("Mesh sync failed, retrying on refresh"); }
    }
  }
  private routes() {
    const best = new Map<string, Route>();
    const revoked = this.node.opts.account?.()?.revoked?.revoked ?? [];
    for (const e of this.edges) {
      if (!this.allowed(e)) continue;
      best.set(e.peer.id, { ...e.peer, path: [e.peer.id] });
      if (Date.now() - e.updated > 65000) continue;
      for (const r of e.routes) if (!revoked.includes(r.idpk) && (best.get(r.id)?.path.length ?? Infinity) > r.path.length) best.set(r.id, r);
    }
    return [...best.values()].slice(0, 200);
  }
  advertise() {
    const routes = this.routes().map(({ id, idpk, path }) => ({ id, idpk, path }));
    for (const e of this.edges) if (this.allowed(e)) {
      try { e.wire.send({ k: "mesh", routes: routes.filter(r => !r.path.includes(e.peer.id)) }); } catch {}
    }
  }
  async roster(fetch: () => Promise<Roster>): Promise<Roster> {
    this.members = [];
    try {
      this.members = this.node.opts.replica?.snapshot().members.map(c => ({ id: c.dev!, idpk: c.pk, name: c.dev! })) ?? [];
    } catch { /* keep LAN discovery available if storage is busy */ }
    this.sync(this.edges);
    this.lan.tick();
    this.advertise();
    try {
      const rows = await fetch();
      this.server = Array.isArray(rows) ? rows.slice(0, 200).filter(r =>
        validId(r?.id) && typeof r.idpk === "string" && /^[a-f0-9]{64}$/.test(r.idpk)) : [];
    } catch { this.server = []; }
    return [...new Map([...this.server, ...this.routes(), ...this.lan.live()].map(p => [p.id, p])).values()].slice(0, 200);
  }
  find(who: { id?: string; name?: string }) {
    // A neighbor can suggest an id, never assign a local device name.
    const pin = this.known().find(p => who.id ? p.id === who.id : p.name.toLowerCase() === who.name?.toLowerCase());
    const id = who.id ?? pin?.id;
    const route = this.routes().find(r => r.id === id);
    const lan = this.lan.live().find(p => p.id === id);
    const info = lan ?? route;
    if (!info) return;
    const name = pin?.idpk === info.idpk ? pin.name : id!;
    return { info: { id: info.id, idpk: info.idpk, name }, lan: !!lan, route };
  }
  signal(to: string, kind: "open", body: Parameters<PeerLink["open"]>[1], route?: Route): ReturnType<PeerLink["open"]>;
  signal(to: string, kind: "rpc", body: Parameters<PeerLink["rpc"]>[1], route?: Route): ReturnType<PeerLink["rpc"]>;
  signal(to: string, kind: "open" | "rpc", body: unknown, route?: Route): Promise<unknown> {
    if (!route) return this.lan.request(to, kind, body);
    const path = [this.node.opts.id, ...route.path], token = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (value?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(token);
        if (value) resolve(value); else reject(Error("mesh signaling failed"));
      };
      const timer = setTimeout(finish, 12000);
      this.pending.set(token, { path, finish });
      try { this.send({ k: "mesh", path, token, kind, body }); } catch { finish(); }
    });
  }
  private send(x: Packet) {
    const next = x.path[x.path.indexOf(this.node.opts.id) + 1];
    const edge = [...this.edges].find(e => e.peer.id === next && this.allowed(e));
    if (!edge) throw Error("mesh route unavailable");
    edge.wire.send(x);
  }
  private receive(edge: Edge, x: Packet) {
    if (!validPath(x.path) || typeof x.token !== "string" || x.token.length > 64) return;
    const i = x.path.indexOf(this.node.opts.id);
    if (i < 1 || x.path[i - 1] !== edge.peer.id) return;
    if (i < x.path.length - 1) {
      try { this.send(x); } catch {}
      return;
    }
    const path = [...x.path].reverse(), from = x.path[0]!;
    if (x.kind === "reply") {
      const pending = this.pending.get(x.token);
      if (pending?.path.join("/") === path.join("/")) pending.finish(x.body);
    } else if (x.kind === "data") {
      const c = this.circuits.get(x.token);
      if (c && c.path.join("/") === path.join("/")) c.deliver(x.body);
    } else if (x.kind === "open" || x.kind === "rpc") {
      void acceptSignal(this.node, from, x.kind, x.body, path).catch(() => null)
        .then(body => this.send({ k: "mesh", token: x.token, path, kind: "reply", body })).catch(() => {});
    }
  }
  wire(path: string[], sid: string): Wire {
    const messages: ((m: unknown) => void)[] = [], ends: (() => void)[] = [];
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      this.circuits.delete(sid);
      for (const f of ends) f();
    };
    if (this.circuits.has(sid)) throw Error("duplicate mesh channel");
    this.circuits.set(sid, { path, close, deliver: m => { for (const f of messages) f(m); } });
    return {
      get open() { return open; }, close,
      onClose: f => { if (open) ends.push(f); else f(); },
      onMessage: f => { messages.push(f); },
      send: body => {
        if (!open) throw Error("mesh channel closed");
        this.send({ k: "mesh", kind: "data", path, token: sid, body });
      },
    };
  }
  close() {
    this.server = [];
    this.lan.close();
    for (const p of this.pending.values()) p.finish();
    for (const c of this.circuits.values()) c.close();
    this.edges.clear();
  }
}
