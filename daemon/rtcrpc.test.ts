import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { RTCPeerConnection } from "werift";
import type { RpcResponse } from "../shared/rpc.ts";
import { RPC_CHANNEL, SEND_HIGH, type Codec, type RtcReply } from "../shared/rtcrpc.ts";
import { createCore, type CoreOut } from "../web/rtccore.ts";

// The device's channel (daemon/rtcrpc.ts) against the tab's channel core (web/rtccore.ts), over two real werift peers in this process.
const tmp = mkdtempSync(join(tmpdir(), "doroko-rtcrpc-"));
const prior = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, NO_STUN: process.env.DOROKO_P2P_NO_STUN };
process.env.HOME = process.env.USERPROFILE = process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = tmp;
process.env.DOROKO_P2P_NO_STUN = "1";
const rtcrpc = await import("./rtcrpc.ts");
const { setLocalAndGather } = await import("./shellrtc.ts");
afterAll(() => {
  rtcrpc.closeAll();
  for (const [k, v] of Object.entries({ HOME: prior.HOME, USERPROFILE: prior.USERPROFILE, LOCALAPPDATA: prior.LOCALAPPDATA, XDG_CONFIG_HOME: prior.XDG_CONFIG_HOME, DOROKO_P2P_NO_STUN: prior.NO_STUN }))
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(tmp, { recursive: true, force: true });
});

const nodeCodec: Codec = {
  deflate: async (b) => new Uint8Array(deflateRawSync(b)),
  inflate: async (b, max) => new Uint8Array(inflateRawSync(b, { maxOutputLength: max })),
};
const log = { info() {}, warn() {}, error() {} } as any;

/** A tab: a werift peer whose DataChannel is driven by the core, the way web/rtcrpc.ts drives it in a browser. */
async function tab(wire: "offer" | "old", exec: (method: string, params: any) => Promise<RpcResponse>) {
  const outs: CoreOut[] = [];
  const replies = new Map<string, RtcReply>();
  const order: string[] = [];
  let rxBytes = 0, binary = 0, text = 0;
  const pc = new RTCPeerConnection({ iceServers: [] });
  const dc = pc.createDataChannel(RPC_CHANNEL, { ordered: true });
  let lastBatch = 0;
  const handle = createCore((m) => {
    outs.push(m);
    if (m.t === "tx") {
      for (const f of m.frames) dc.send(typeof f === "string" ? f : Buffer.from(f));
      lastBatch = m.batch;
      queueMicrotask(() => handle({ t: "room", ch: 1, batch: lastBatch, bytes: Math.max(0, SEND_HIGH - dc.bufferedAmount) }));
    }
    if (m.t === "reply") { replies.set(m.reply.id, m.reply); order.push(m.reply.id); }
  }, { codec: nodeCodec });
  dc.onMessage.subscribe((raw) => {
    if (typeof raw === "string") { text++; rxBytes += raw.length; handle({ t: "rx", ch: 1, data: raw }); }
    else { binary++; const b = raw as Buffer; rxBytes += b.length; handle({ t: "rx", ch: 1, data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer }); }
  });
  const next = <T extends CoreOut["t"]>(t: T) => new Promise<Extract<CoreOut, { t: T }>>((resolve, reject) => {
    const deadline = Date.now() + 10_000;
    const check = () => { const m = outs.find((o) => o.t === t); if (m) return resolve(m as any); if (Date.now() > deadline) return reject(new Error(`no ${t}`)); setTimeout(check, 5); };
    check();
  });
  handle({ t: "kx", ch: 1 });
  const offer = await next("offer");
  expect(offer.wire).toBe(2);
  await setLocalAndGather(pc, await pc.createOffer(), false);
  const res = await rtcrpc.open(log, { sdp: pc.localDescription!.sdp, offer: offer.offer, client: "test-client-" + crypto.randomUUID().slice(0, 8), ice: [], ...(wire === "offer" ? { wire: offer.wire } : {}) },
    (method, params) => exec(method, params), false);
  handle({ t: "start", ch: 1, answer: res.answer, wire: res.wire ?? 1 });
  await next("ready");
  await pc.setRemoteDescription({ type: "answer", sdp: res.sdp });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("channel did not open")), 10_000);
    dc.stateChanged.subscribe((s) => { if (s === "open") { clearTimeout(t); resolve(); } });
    if (dc.readyState === "open") { clearTimeout(t); resolve(); }
  });
  handle({ t: "open", ch: 1, bytes: SEND_HIGH });
  let n = 0;
  const call = (method: string, params: unknown = {}) => {
    const id = `req-${wire}-${++n}-xxxx`;
    handle({ t: "req", ch: 1, id, method, params });
    return new Promise<RtcReply>((resolve, reject) => {
      const deadline = Date.now() + 20_000;
      const check = () => { const r = replies.get(id); if (r) return resolve(r); if (Date.now() > deadline) return reject(new Error(`no reply to ${method}`)); setTimeout(check, 5); };
      check();
    });
  };
  return { call, order, res, stats: () => ({ rxBytes, binary, text }), close: () => { handle({ t: "close", ch: 1 }); pc.close(); } };
}

const TEXT = "a log line that repeats, like most JSON and text does\n".repeat(60_000); // ~3.2 MB that compresses well
const IMAGE = Buffer.from(crypto.getRandomValues(new Uint8Array(2_000_000))).toString("base64"); // ~2.7 MB that does not (like a screenshot)
const exec = async (method: string, params: any): Promise<RpcResponse> =>
  method === "fs.read" ? { ok: true, result: { text: params.kind === "text" ? TEXT : params.kind === "image" ? IMAGE : "small" } } : { ok: false, error: "unknown" };

describe("direct channel: device <-> tab core", () => {
  for (const wire of ["offer", "old"] as const) {
    test(`${wire === "offer" ? "wire 2" : "wire 1 (older tab)"}: a small reply overtakes a big one, and both arrive intact`, async () => {
      const t = await tab(wire, exec);
      try {
        expect(t.res.wire ?? 1).toBe(wire === "offer" ? 2 : 1);
        const big = t.call("fs.read", { kind: "image" });
        await Bun.sleep(30); // the big reply is on its way
        const small = await t.call("fs.read", { kind: "small" });
        expect(small.result).toEqual({ text: "small" });
        expect((await big).result).toEqual({ text: IMAGE });
        expect(t.order[0]).toContain("-2-"); // the small one, asked second, came first
        const s = t.stats();
        if (wire === "offer") { expect(s.binary).toBeGreaterThan(0); expect(s.rxBytes).toBeLessThan(IMAGE.length * 0.8); } // raw bytes, no second base64
        else { expect(s.binary).toBe(0); expect(s.rxBytes).toBeGreaterThan(IMAGE.length * 1.3); }
      } finally { t.close(); }
    }, 30_000);
  }

  test("wire 2 compresses text replies, but not secrets", async () => {
    const t = await tab("offer", async (method) => method === "vault.read" ? { ok: true, result: { text: TEXT.slice(0, 200_000) } } : exec(method, { kind: "text" }));
    try {
      expect((await t.call("fs.read")).result).toEqual({ text: TEXT });
      const afterText = t.stats().rxBytes;
      expect(afterText).toBeLessThan(TEXT.length / 20);
      await t.call("vault.read");
      expect(t.stats().rxBytes - afterText).toBeGreaterThan(200_000);
    } finally { t.close(); }
  }, 30_000);
});
