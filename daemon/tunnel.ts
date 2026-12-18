import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "./log.ts";
import { configDir } from "./paths.ts";
import type { PeerNode, StreamHandle, StreamIO } from "./peer.ts";
import { clearExposed, unexposePort } from "./policycli.ts";
import { tunnelPolicy } from "./policy.ts";
import { Mux } from "./tunnelmux.ts";

/**
 * Port tunnels between the person's own devices, end-to-end encrypted (the server only relays sealed frames).
 *
 *   the device that runs the service        `doroko expose 3000`            this device lets its other devices reach 127.0.0.1:3000
 *   the device where you want to open it    `doroko tunnel add work001 3000`  localhost:3000 here now reaches that service
 *
 * A tunnel can only ever reach 127.0.0.1 / ::1 on a port the owner exposed on that device. Nothing is exposed by default.
 */

// ---------------- the device that runs the service ----------------
/** A stream was opened to this device: serve connections to exposed loopback ports on it. */
const inboundMuxes = new Set<{ peer: string; mux: Mux }>();
/** Who is using this device's exposed ports right now, for the dashboard. */
export function inbound(): { peer: string; connections: number; ports: number[] }[] {
  return [...inboundMuxes].filter((i) => i.mux.count > 0).map((i) => ({ peer: i.peer, connections: i.mux.count, ports: i.mux.portsInUse() }));
}
/** End every connection that is using an exposed port that is no longer exposed (all of them, when nothing is). Returns how many. */
export function revalidateInbound(): number { let n = 0; for (const i of inboundMuxes) n += i.mux.revalidate(); return n; }

export function respond(logger: Logger, peer: { id: string; name: string }, io: StreamIO): StreamHandle {
  const name = peer.name.replace(/[\r\n"\x00-\x1f\x7f]+/g, " ").slice(0, 60);
  const seen = new Set<number>();
  const mux = new Mux({
    send: (f) => io.send(f),
    allow: (port) => tunnelPolicy().ports.includes(port), // read again for every connection: unexposing takes effect at once
    log: (m) => logger.info(`tunnel from "${name}": ${m}`),
    onActivity: () => {},
  });
  const onFrame = (f: unknown) => {
    const m = f as { k?: unknown; port?: unknown };
    if (m?.k === "open" && typeof m.port === "number" && !seen.has(m.port) && tunnelPolicy().ports.includes(m.port)) { seen.add(m.port); logger.info(`tunnel: "${name}" is using exposed port ${m.port}`); }
    return mux.onFrame(f);
  };
  const entry = { peer: name, mux };
  inboundMuxes.add(entry);
  const sweep = setInterval(() => { const n = mux.revalidate(); if (n) logger.info(`tunnel from "${name}": ${n} connection${n === 1 ? "" : "s"} closed (the port is no longer exposed)`); }, 1000);
  return { onFrame, onEnd: () => { clearInterval(sweep); inboundMuxes.delete(entry); mux.closeAll(); } };
}

// ---------------- the device where the port opens ----------------
export type TunnelDef = { device: string; remote: number; local: number };
export type TunnelState = TunnelDef & { state: "listening" | "error"; error?: string; connections: number; peer?: string };

const file = () => join(configDir(), "tunnels.json");
const stateFile = () => join(configDir(), "tunnels-state.json");
const okPort = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535;

export function loadTunnels(): TunnelDef[] {
  try {
    const j = JSON.parse(readFileSync(file(), "utf8").replace(/^\uFEFF/, ""));
    return Array.isArray(j?.tunnels) ? j.tunnels.filter((t: any) => t && typeof t.device === "string" && t.device.length > 0 && t.device.length <= 100 && okPort(t.remote) && okPort(t.local)) : [];
  } catch { return []; }
}
function saveTunnels(list: TunnelDef[]) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = file() + ".tmp";
  writeFileSync(tmp, JSON.stringify({ v: 1, tunnels: list }, null, 2), { mode: 0o600 });
  renameSync(tmp, file());
}
export function addTunnel(device: string, remote: number, local = remote): TunnelDef {
  if (!device.trim() || device.length > 100) throw new Error("name the device (see the dashboard's device list)");
  if (!okPort(remote) || !okPort(local)) throw new Error("ports are 1-65535");
  const list = loadTunnels();
  if (list.some((t) => t.local === local)) throw new Error(`localhost:${local} is already used by another tunnel (see: doroko tunnel list)`);
  const t = { device: device.trim(), remote, local };
  saveTunnels([...list, t]);
  return t;
}
export function removeTunnel(local: number): TunnelDef {
  const list = loadTunnels();
  const t = list.find((x) => x.local === local);
  if (!t) throw new Error(`no tunnel on localhost:${local} (see: doroko tunnel list)`);
  saveTunnels(list.filter((x) => x !== t));
  return t;
}
export function readTunnelState(): { at: number; tunnels: TunnelState[] } | null {
  try { const j = JSON.parse(readFileSync(stateFile(), "utf8")); return j && Array.isArray(j.tunnels) ? j : null; } catch { return null; }
}

type Link = { mux: Mux; io: StreamIO; idleSince: number; ping: ReturnType<typeof setInterval> };
type Entry = { def: TunnelDef; listener?: { stop(force?: boolean): void }; error?: string; peer?: string; socks: Set<Bun.Socket<any>> };
const PING_MS = 60_000, IDLE_CLOSE_MS = 4 * 60_000;

/** Keeps a local listener for each configured tunnel, and one encrypted stream per device they lead to. */
export class TunnelManager {
  private entries = new Map<number, Entry>();           // by local port
  private links = new Map<string, Link>();               // by device name (lower case)
  private connecting = new Map<string, Promise<Link>>();
  private timer?: ReturnType<typeof setInterval>;
  private sig = "";
  private lastState = "";
  constructor(private o: { node: () => PeerNode; logger: Logger }) {}

  start() {
    this.sync();
    this.timer = setInterval(() => this.sync(), 2000); // the config is edited by the CLI: notice it without a restart
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    for (const e of this.entries.values()) { try { e.listener?.stop(true); } catch {} }
    this.entries.clear();
    this.closeStreams();
  }
  /** The link to the server dropped: every stream was sealed to that connection and is over; the next connection starts a new one. */
  closeStreams() {
    for (const l of this.links.values()) { clearInterval(l.ping); try { l.mux.closeAll(); } catch {} }
    this.links.clear();
  }

  /** The tunnels as they are right now (the dashboard shows this). */
  status(): TunnelState[] {
    return [...this.entries.values()].map((e) => ({
      ...e.def, state: e.listener ? "listening" : "error", ...(e.error ? { error: e.error } : {}),
      connections: e.socks.size, ...(e.peer ? { peer: e.peer } : {}),
    }));
  }
  /** Close one tunnel for good: it leaves the config, stops listening, and every connection through it ends now. */
  kill(local: number): TunnelDef {
    const def = removeTunnel(local);
    this.dropEntry(local);
    this.o.logger.info(`tunnel closed from the dashboard: localhost:${local}`);
    return def;
  }
  /** Close every tunnel opened from here. Returns how many. */
  killAll(): number {
    const defs = loadTunnels();
    for (const d of defs) { try { removeTunnel(d.local); } catch {} this.dropEntry(d.local); }
    this.closeStreams();
    this.sync();
    return defs.length;
  }
  private dropEntry(local: number) {
    const e = this.entries.get(local);
    if (!e) return;
    try { e.listener?.stop(true); } catch {}
    for (const s of [...e.socks]) { try { s.end(); } catch {} }
    this.entries.delete(local);
    this.sig = ""; this.writeState();
  }

  private sync() {
    let sig = "none";
    try { const st = statSync(file()); sig = `${st.mtimeMs}:${st.size}`; } catch {}
    if (sig !== this.sig) {
      this.sig = sig;
      const want = loadTunnels();
      for (const [port, e] of [...this.entries]) {
        const w = want.find((t) => t.local === port);
        if (!w || w.device !== e.def.device || w.remote !== e.def.remote) { this.dropEntry(port); this.o.logger.info(`tunnel closed: localhost:${port}`); }
      }
      for (const def of want) if (!this.entries.has(def.local)) this.open(def);
    }
    for (const [name, l] of [...this.links]) { // a stream with nothing on it for a while ends (its channel would expire anyway)
      if (l.mux.count > 0) l.idleSince = Date.now();
      else if (Date.now() - l.idleSince > IDLE_CLOSE_MS) { clearInterval(l.ping); l.io.close(); this.links.delete(name); }
    }
    this.writeState();
  }

  private open(def: TunnelDef) {
    const entry: Entry = { def, socks: new Set() };
    this.entries.set(def.local, entry);
    try {
      entry.listener = Bun.listen<{ id?: number; mux?: Mux; entry?: Entry }>({
        hostname: "127.0.0.1", // this device only: a tunnel is never offered to the network
        port: def.local,
        socket: {
          open: (sock) => { sock.data = { entry }; entry.socks.add(sock); try { sock.pause(); } catch {} void this.accept(sock, entry); },
          data: (sock, d) => sock.data?.mux?.onLocalData(sock.data.id, d),
          close: (sock) => { entry.socks.delete(sock); sock.data?.mux?.onLocalClose(sock.data.id); },
          error: (sock) => { entry.socks.delete(sock); sock.data?.mux?.onLocalClose(sock.data.id); },
          drain: (sock) => sock.data?.mux?.onLocalDrain(sock.data.id),
        },
      });
      this.o.logger.info(`tunnel: localhost:${def.local} now reaches port ${def.remote} on "${def.device}" (end-to-end encrypted)`);
    } catch (e) {
      entry.error = `cannot listen on localhost:${def.local}: ${(e as Error).message.slice(0, 100)}`;
      this.o.logger.warn(`tunnel: ${entry.error}`);
    }
  }

  private async accept(sock: Bun.Socket<{ id?: number; mux?: Mux; entry?: Entry }>, entry: Entry) {
    try {
      const link = await this.link(entry.def.device);
      entry.error = undefined; entry.peer = entry.def.device;
      sock.data.mux = link.mux;
      link.mux.attach(sock, entry.def.remote);
    } catch (e) {
      entry.error = (e as Error).message.slice(0, 200);
      this.o.logger.warn(`tunnel to "${entry.def.device}": ${entry.error}`);
      try { sock.end(); } catch {}
    }
  }

  /** The stream to a device, made on first use (a handshake signed by both devices' keys) and shared by every connection to it. */
  private link(device: string): Promise<Link> {
    const key = device.toLowerCase();
    const have = this.links.get(key);
    if (have) return Promise.resolve(have);
    let p = this.connecting.get(key);
    if (!p) {
      p = (async () => {
        const ch = await this.o.node().connect({ name: device });
        ch.commit(); // you set this tunnel up yourself: that is your yes to this device's key (first time: compare `doroko fingerprint` there)
        if (ch.contact.firstContact) this.o.logger.warn(`tunnel: remembered the key of "${ch.contact.name}" (${ch.contact.fingerprint}); compare it with \`doroko fingerprint\` on that device`);
        let mux!: Mux;
        const io = ch.openStream({ onFrame: (f) => mux.onFrame(f), onEnd: () => { mux.closeAll(); const l = this.links.get(key); if (l?.mux === mux) { clearInterval(l.ping); this.links.delete(key); } } });
        mux = new Mux({ send: (f) => io.send(f), log: (m) => this.o.logger.info(`tunnel to "${ch.contact.name}": ${m}`) });
        const link: Link = { mux, io, idleSince: Date.now(), ping: setInterval(() => { if (mux.count > 0) io.send({ k: "ping" }).catch(() => {}); }, PING_MS) };
        this.links.set(key, link);
        return link;
      })().finally(() => this.connecting.delete(key));
      this.connecting.set(key, p);
    }
    return p;
  }

  private writeState() {
    const tunnels: TunnelState[] = [...this.entries.values()].map((e) => ({
      ...e.def, state: e.error && !e.listener ? "error" : e.listener ? "listening" : "error",
      ...(e.error ? { error: e.error } : {}), connections: this.links.get(e.def.device.toLowerCase())?.mux.count ?? 0, ...(e.peer ? { peer: e.peer } : {}),
    }));
    const text = JSON.stringify({ tunnels });
    if (text === this.lastState) return;
    this.lastState = text;
    try { writeFileSync(stateFile() + ".tmp", JSON.stringify({ at: Date.now(), tunnels }), { mode: 0o600 }); renameSync(stateFile() + ".tmp", stateFile()); } catch {}
  }
}

export const tunnelsConfigured = () => existsSync(file());

// The one manager this daemon runs (the dashboard's requests reach it through here).
let manager: TunnelManager | null = null;
export const setManager = (m: TunnelManager | null) => { manager = m; };
export const getManager = () => manager;

/** Revoking is always allowed, from the dashboard or the CLI, even on a read-only device: closing something can never be the dangerous direction. */
export function killTunnel(local: number): TunnelDef { return manager ? manager.kill(local) : removeTunnel(local); }
export function revokePort(port: number): number[] { const left = unexposePort(port); revalidateInbound(); return left; }
export function killEverything(): { opened: number; exposed: number } {
  const opened = manager ? manager.killAll() : loadTunnels().map((t) => removeTunnel(t.local)).length;
  const exposed = clearExposed();
  revalidateInbound();
  return { opened, exposed };
}

/** What the dashboard shows for this device: tunnels opened from here, ports exposed here, and who is using them. */
export function dashboardStatus(exposed: number[]) {
  return { opened: manager?.status() ?? [], exposed, inbound: inbound() };
}
