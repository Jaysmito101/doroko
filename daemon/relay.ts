import { RelayPipe, type RelayBody, type RelayIn, type RelayOut } from "../shared/relay.ts";

/**
 * This device's ends of channels the server relays (shared/relay.ts), over its one connection to the server. A pipe exists only once the
 * two ends agreed on its id inside an encrypted, authenticated setup, and what travels on it is sealed: a frame the server makes up, or
 * one for a pipe nobody agreed on, goes nowhere.
 */
let out: ((m: RelayOut) => void) | null = null;
const pipes = new Map<string, { pipe: RelayPipe; from: string }>();

export function connect(send: ((m: RelayOut) => void) | null) {
  out = send;
  if (!send) for (const { pipe } of [...pipes.values()]) pipe.finish("the connection to the server dropped");
}
/** `peer`: the device at the other end, or "" for a browser. `opens`: this end starts the channel, so the server learns from it where it goes. */
export function open(ch: string, peer: string, opens = false): RelayPipe {
  if (!out) throw new Error("not connected to the Doroko server right now");
  if (pipes.has(ch)) throw new Error("that relayed channel already exists");
  const pipe = new RelayPipe(ch, (b: RelayBody) => {
    if (!out) throw new Error("not connected to the Doroko server right now");
    out({ t: "relay", ch, ...(opens ? { to: peer } : {}), ...b } as RelayOut);
  });
  pipes.set(ch, { pipe, from: peer });
  const finish = pipe.finish.bind(pipe);
  pipe.finish = (why) => { pipes.delete(ch); finish(why); };
  return pipe;
}
export function receive(m: RelayIn) {
  const p = pipes.get(m.ch);
  if (!p || p.from !== (m.from ?? "")) return;
  const { t: _, ch: __, from: ___, ...body } = m;
  p.pipe.receive(body as RelayBody);
}
