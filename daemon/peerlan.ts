import { createSocket, type Socket } from "node:dgram";
import { createHash, randomUUID } from "node:crypto";
import { verifySignature } from "./identity.ts";
import type { PeerInfo, PeerNode } from "./peer.ts";
import { acceptSignal } from "./peersignal.ts";
import { Unanswered } from "./peerrtc.ts";

const group = "239.255.68.75", port = 42675;
const tag = (pk: string, minute: number) => createHash("sha256").update("doroko-lan-v1/" + pk + "/" + minute).digest("hex").slice(0, 32);
const signed = (text: string) => Buffer.from("doroko-lan-v1/" + text);
type Address = { host: string; port: number };
type Packet = { at: number; source: string; nonce: string; kind: string; to?: string; body?: unknown; reply?: string; port: number };

// Shared multicast listener for announcements only. Signaling uses a per-process unicast socket.
export class Lan {
  private listener?: Socket;
  private socket?: Socket;
  private addresses = new Map<string, Address & { peer: PeerInfo; at: number }>();
  private seen = new Map<string, number>();
  private pending = new Map<string, { id: string; finish(value?: unknown): void }>();
  private budget = 0;
  constructor(private node: PeerNode, private known: () => PeerInfo[]) {}
  live() {
    const now = Date.now();
    return [...this.addresses.values()].filter(a => now - a.at < 65000).map(a => a.peer);
  }
  tick() {
    this.budget = 256;
    for (const [key, at] of this.seen) if (Date.now() - at > 65000) this.seen.delete(key);
    for (const [key, a] of this.addresses) if (Date.now() - a.at > 65000) this.addresses.delete(key);
    if (this.socket) return this.announce();
    try {
      const listener = this.listener = createSocket({ type: "udp4", reuseAddr: true });
      const socket = this.socket = createSocket("udp4");
      const fail = () => { if (this.socket === socket) this.close(); }, later = () => { setTimeout(fail, 0); }; // Bun cannot close a socket inside its own bind callback
      for (const s of [listener, socket]) {
        s.on("error", fail);
        s.on("message", (buf, r) => {
          if (this.socket !== socket || buf.length > (s === listener ? 600 : 48000) || this.budget-- <= 0) return;
          try { this.receive(buf, r.address, r.port, s === listener); } catch {}
        });
      }
      listener.bind(port, () => {
        try { listener.addMembership(group); listener.unref(); } catch { later(); }
      });
      socket.bind(0, () => {
        try { socket.setMulticastTTL(1); socket.unref(); this.announce(); } catch { later(); }
      });
    } catch { this.close(); }
  }
  private announce() {
    try { this.send({ host: group, port }, { kind: "hello" }); } catch {}
  }
  private send(addr: Address, fields: Pick<Packet, "kind" | "to" | "body" | "reply">, nonce = randomUUID()) {
    const socket = this.socket, a = this.node.opts.account?.();
    if (!socket || !a || a.revoked?.revoked.includes(a.cred.pk)) throw Error("LAN unavailable");
    const at = Date.now(), source = tag(a.cred.pk, Math.floor(at / 60000));
    const text = JSON.stringify({ ...fields, nonce, source, at, port: socket.address().port });
    const buf = Buffer.from(this.node.opts.identity.sign(signed(text)) + text);
    if (buf.length > 48000) throw Error("LAN signal too large");
    socket.send(buf, addr.port, addr.host, () => {});
  }
  private receive(buf: Buffer, host: string, port: number, multicast: boolean) {
    const raw = buf.toString(), text = raw.slice(128), p = JSON.parse(text) as Packet;
    const a = this.node.opts.account?.(), now = Date.now();
    if (!a || a.revoked?.revoked.includes(a.cred.pk) || !Number.isSafeInteger(p.at) || Math.abs(now - p.at) > 30000
      || p.port !== port || typeof p.nonce !== "string" || p.nonce.length !== 36 || this.seen.has(p.nonce)
      || (multicast ? p.kind !== "hello" : p.to !== this.node.opts.id)) return;
    const peer = this.known().find(d => tag(d.idpk, Math.floor(p.at / 60000)) === p.source);
    if (!peer || peer.id === this.node.opts.id || a.revoked?.revoked.includes(peer.idpk)
      || !verifySignature(peer.idpk, signed(text), raw.slice(0, 128))) return;
    this.seen.set(p.nonce, now);
    const addr = { host, port, at: now, peer };
    this.addresses.set(peer.id, addr);
    if (p.kind === "reply" && p.reply) {
      const q = this.pending.get(p.reply);
      if (q?.id === peer.id) q.finish(p.body);
    } else if (p.kind === "open" || p.kind === "rpc") {
      void acceptSignal(this.node, peer.id, p.kind, p.body).catch(() => null)
        .then(body => this.send(addr, { kind: "reply", reply: p.nonce, to: peer.id, body })).catch(() => {});
    }
  }
  request(id: string, kind: string, body: unknown) {
    const addr = this.addresses.get(id), nonce = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const finish = (value?: unknown) => {
        this.pending.delete(nonce);
        clearTimeout(timer);
        if (value) resolve(value); else reject(new Unanswered("the other device did not answer on the local network"));
      };
      const timer = setTimeout(finish, kind === "open" ? 2500 : 15000);
      this.pending.set(nonce, { id, finish });
      try { if (addr) this.send(addr, { to: id, kind, body }, nonce); else finish(); } catch { finish(); }
    });
  }
  close() {
    for (const s of [this.listener, this.socket]) try { s?.close(); } catch {}
    this.listener = this.socket = undefined;
    this.addresses.clear();
    for (const p of this.pending.values()) p.finish();
  }
}
