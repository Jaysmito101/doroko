import type { PqDir, PqSession } from "../shared/pqc.ts";
import type { RelayPipe } from "../shared/relay.ts";
import { BinReassembler, SEND_HIGH, toBinFrames } from "../shared/rtcrpc.ts";
import { inbox, type Wire } from "./peerrtc.ts";

const te = new TextEncoder(), td = new TextDecoder("utf-8", { fatal: true });

/**
 * A wire between two devices through the server's relay. Unlike WebRTC it has no encryption of its own, so every message, whatever it is
 * (requests, pings, mesh routes, settings sync), is sealed whole with the channel's keys before it leaves. A frame that does not
 * authenticate, or comes twice, ends the wire.
 */
export function relayWire(pipe: RelayPipe, session: PqSession, mine: PqDir): Wire {
  const theirs: PqDir = mine === "c" ? "s" : "c";
  const heard = inbox(), ends: (() => void)[] = [], bin = new BinReassembler();
  let queue: Uint8Array[] = [], queued = 0, n = 0, tx = Promise.resolve(), rx = Promise.resolve(), open = pipe.open;
  const end = () => { if (!open) return; open = false; queue = []; pipe.close(); for (const f of ends) try { f(); } catch { /* the rest still hear it */ } };
  const pump = () => {
    try { while (open && queue.length && pipe.bufferedAmount < SEND_HIGH) { const f = queue.shift()!; queued -= f.length; pipe.send(f); } } catch { end(); }
  };
  pipe.onroom = pump;
  pipe.onclose = end;
  pipe.onmessage = (raw) => {
    const whole = typeof raw === "string" ? "bad" : bin.add(raw);
    if (whole === "bad") return end();
    if (whole === null) return;
    rx = rx.then(async () => {
      if (!open) return;
      const m: unknown = JSON.parse(td.decode(await session.open(theirs, whole)));
      heard.deliver(m);
    }).catch(end);
  };
  return {
    get open() { return open; },
    transport: "Server relay",
    get pending() { return queued + pipe.bufferedAmount; },
    close: end,
    onMessage: heard.listen,
    onClose(f) { if (open) ends.push(f); else f(); },
    send(m) {
      if (!open) throw new Error("the relayed channel to the other device closed");
      const seq = session.reserve(mine), text = te.encode(JSON.stringify(m));
      tx = tx.then(async () => {
        for (const f of toBinFrames(await session.sealAt(mine, seq, text), n++)) { queue.push(f); queued += f.length; }
        pump();
      }).catch(end);
    },
  };
}
