import type { RelayBody, RelayEnd, RelayIn } from "../shared/relay.ts";

/**
 * Relayed channels (shared/relay.ts): the server passes sealed frames between a browser and a device, or two devices, of one account when
 * WebRTC cannot connect them. It never reads a frame. It checks that both ends belong to the account and that the account turned its relay
 * on, and keeps a traffic budget per account. Nothing is quietly dropped (the channel inside would stall): a channel over its budget, or
 * one whose far end does not keep up, is ended, and the ends start another.
 */
export type RelaySink = { send(m: RelayIn): void; buffered(): number };
type End = { /** A tab's socket, or a device's id. */ key: object | string; sink: () => RelaySink | undefined; from?: string };
type Route = { owner: string; a: End; dev: string; at: number };
export type RelayDeps = {
  /** Whether this account has the relay on. */
  on(owner: string): boolean;
  /** A connected device of that account. Devices choose their own ids, so an id means nothing without the account. */
  device(owner: string, id: string): RelaySink | undefined;
  now?: () => number;
};
const RATE = 8 * 1024 * 1024, BURST = 32 * 1024 * 1024; // characters a second, per account
const MAX_QUEUED = 8 * 1024 * 1024, MAX_ROUTES = 64, IDLE_MS = 3 * 60_000;

export function makeRelay(deps: RelayDeps) {
  const now = deps.now ?? Date.now;
  const routes = new Map<string, Route>();
  const budget = new Map<string, { left: number; at: number }>();
  const spend = (owner: string, n: number) => {
    const t = now(), b = budget.get(owner) ?? { left: BURST, at: t };
    b.left = Math.min(BURST, b.left + ((t - b.at) / 1000) * RATE); b.at = t;
    budget.set(owner, b);
    if (b.left < n) return false;
    b.left -= n;
    return true;
  };
  const end = (ch: string, why: RelayEnd, tell: "a" | "dev" | "both") => {
    const r = routes.get(ch);
    if (!r) return;
    routes.delete(ch);
    if (tell !== "dev") r.a.sink()?.send({ t: "relay", ch, ...(typeof r.a.key === "string" ? { from: r.dev } : {}), end: why });
    if (tell !== "a") deps.device(r.owner, r.dev)?.send({ t: "relay", ch, from: r.a.from ?? "", end: why });
  };
  const where = (f: (r: Route) => boolean) => [...routes].filter(([, r]) => f(r)).map(([ch, r]) => [ch, r] as const);

  /** One frame from an end. `to`: the device it opens this channel to. */
  function pass(sender: End, owner: string, to: string | undefined, ch: string, body: RelayBody) {
    const refuse = (why: RelayEnd) => { if (!("end" in body)) sender.sink()?.send({ t: "relay", ch, ...(typeof sender.key === "string" ? { from: to ?? "" } : {}), end: why }); };
    let r = routes.get(ch);
    if (!r) {
      if ("end" in body) return;
      if (!to || to === sender.key) return refuse("gone");
      if (!deps.on(owner)) return refuse("off");
      if (!deps.device(owner, to)) return refuse("offline"); // or not of this account: no hint which
      if (where((x) => x.owner === owner).length >= MAX_ROUTES) return refuse("busy");
      routes.set(ch, r = { owner, a: sender, dev: to, at: now() });
    }
    const mine = owner !== r.owner ? null : sender.key === r.a.key ? "a" : sender.key === r.dev ? "dev" : null;
    if (!mine) return refuse("gone"); // someone else's channel
    const far = mine === "a" ? deps.device(r.owner, r.dev) : r.a.sink();
    if ("end" in body) return end(ch, "gone", mine === "a" ? "dev" : "a");
    if (!far) return end(ch, "offline", mine);
    if (far.buffered() > MAX_QUEUED || !spend(r.owner, "d" in body ? body.d.length : 32)) return end(ch, "busy", "both");
    r.at = now();
    far.send({ t: "relay", ch, ...(mine === "a" ? { from: r.a.from ?? "" } : typeof r.a.key === "string" ? { from: r.dev } : {}), ...body });
  }
  return {
    fromBrowser(socket: object, sink: RelaySink, owner: string, to: string | undefined, ch: string, body: RelayBody) { pass({ key: socket, sink: () => sink }, owner, to, ch, body); },
    fromDevice(owner: string, id: string, to: string | undefined, ch: string, body: RelayBody) { pass({ key: id, from: id, sink: () => deps.device(owner, id) }, owner, to, ch, body); },
    /** A browser tab or a device disconnected, or an account turned its relay off. */
    dropBrowser(socket: object) { for (const [ch] of where((r) => r.a.key === socket)) end(ch, "gone", "dev"); },
    dropDevice(owner: string, id: string) { for (const [ch, r] of where((x) => x.owner === owner && (x.dev === id || x.a.key === id))) end(ch, "gone", r.dev === id ? "a" : "dev"); },
    dropAccount(owner: string) { for (const [ch] of where((r) => r.owner === owner)) end(ch, "off", "both"); },
    sweep() { const t = now(); for (const [ch] of where((r) => t - r.at > IDLE_MS)) end(ch, "gone", "both"); for (const [o, b] of budget) if (t - b.at > IDLE_MS) budget.delete(o); },
    /** How many channels an account has open here. */
    channels: (owner: string) => where((r) => r.owner === owner).length,
    get size() { return routes.size; },
  };
}
