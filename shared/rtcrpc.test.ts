import { describe, expect, test } from "bun:test";
import { BinReassembler, FRAME_BYTES, FRAME_CHARS, Reassembler, SendQueue, mayCompress, packPlain, toBinFrames, toFrames, unpackPlain, validIceServers, type Codec } from "./rtcrpc.ts";

test("a message split into frames comes back whole, in any frame order", () => {
  const text = "x".repeat(FRAME_CHARS * 3 + 17);
  const frames = toFrames(text, 7);
  expect(frames.length).toBe(4);
  const r = new Reassembler();
  expect(r.add(frames[2]!)).toBeNull(); expect(r.add(frames[0]!)).toBeNull(); expect(r.add(frames[3]!)).toBeNull();
  expect(r.add(frames[1]!)).toBe(text);
  expect(new Reassembler().add(toFrames("hi", 1)[0]!)).toBe("hi");
});

test("malformed, duplicate and oversized frames are refused", () => {
  const r = new Reassembler();
  expect(r.add("not json")).toBe("bad");
  expect(r.add(JSON.stringify({ f: 1, i: 2, n: 2, d: "" }))).toBe("bad");
  expect(r.add(JSON.stringify({ f: 1, i: 0, n: 1e9, d: "" }))).toBe("bad");
  expect(r.add(JSON.stringify({ f: 1, i: 0, n: 1, d: "x".repeat(FRAME_CHARS + 1) }))).toBe("bad");
  const two = toFrames("y".repeat(FRAME_CHARS + 1), 3);
  expect(r.add(two[0]!)).toBeNull();
  expect(r.add(two[0]!)).toBe("bad");
});

test("ICE servers: only stun/turn urls with plain credentials", () => {
  expect(validIceServers(undefined)).toEqual([]);
  expect(validIceServers([{ urls: "turn:turn.example.com:3478?transport=udp", username: "1700000000:ab", credential: "c2VjcmV0" }])).toHaveLength(1);
  expect(validIceServers([{ urls: "http://evil" }])).toBeNull();
  expect(validIceServers([{ urls: "turn:a", username: "x\n" }])).toBeNull();
  expect(validIceServers(new Array(7).fill({ urls: "stun:a" }))).toBeNull();
});

describe("wire 2 frames", () => {
  test("binary frames reassemble in any order; malformed ones are refused", () => {
    const msg = new Uint8Array(FRAME_BYTES * 2 + 5).map((_, i) => i & 0xff);
    const frames = toBinFrames(msg, 9);
    expect(frames.length).toBe(3);
    const r = new BinReassembler();
    expect(r.add(frames[1]!)).toBeNull(); expect(r.add(frames[2]!)).toBeNull();
    expect(r.add(frames[0]!)).toEqual(msg);
    expect(new BinReassembler().add(toBinFrames(new Uint8Array([1, 2]), 1)[0]!)).toEqual(new Uint8Array([1, 2]));
    expect(r.add(new Uint8Array([1, 2, 3]))).toBe("bad");
    const dup = new BinReassembler(); expect(dup.add(frames[0]!)).toBeNull(); expect(dup.add(frames[0]!)).toBe("bad");
    const huge = toBinFrames(new Uint8Array(4), 1)[0]!; new DataView(huge.buffer).setUint32(9, 1e9); expect(new BinReassembler().add(huge)).toBe("bad");
  });

  test("plaintext packing compresses only when allowed and worth it", async () => {
    const { deflateRawSync, inflateRawSync } = await import("node:zlib");
    const codec = {
      deflate: async (b: Uint8Array) => new Uint8Array(deflateRawSync(b)),
      inflate: async (b: Uint8Array, max: number) => new Uint8Array(inflateRawSync(b, { maxOutputLength: max })),
    } as Codec;
    const big = JSON.stringify({ text: "hello ".repeat(2000) });
    const z = await packPlain(big, codec, true);
    expect(z[0]).toBe(1); expect(z.length).toBeLessThan(big.length / 10);
    expect(await unpackPlain(z, codec)).toBe(big);
    expect((await packPlain(big, codec, false))[0]).toBe(0);
    expect((await packPlain("{}", codec, true))[0]).toBe(0);
    expect(await unpackPlain(await packPlain(big, null, true), null)).toBe(big);
    await expect(unpackPlain(new Uint8Array([7, 1]), codec)).rejects.toThrow();
    expect(mayCompress("fs.read")).toBe(true);
    for (const m of ["vault.read", "chat.secret", "account.pin", "terminal.signal", undefined]) expect(mayCompress(m)).toBe(false);
  });
});

describe("send scheduler", () => {
  const drain = (q: SendQueue) => { const out: string[] = []; for (let f = q.next(); f !== undefined; f = q.next()) out.push(f as string); return out; };

  test("a small reply overtakes a big one; one lane keeps its order", () => {
    const q = new SendQueue(40);
    q.fill(q.hold(1, "r:big"), ["B1", "B2", "B3", "B4"]);
    expect(q.next()).toBe("B1");
    q.fill(q.hold(2, "r:small"), ["s"]);
    const p1 = q.hold(3, "push"), p2 = q.hold(4, "push");
    q.fill(p2, ["p2"]); // sealed first, but its lane waits for p1
    expect(q.next()).toBe("s");
    expect(q.next()).toBe("B2");
    q.fill(p1, ["p1"]);
    expect(drain(q)).toEqual(["p1", "p2", "B3", "B4"]);
  });

  test("pings go first, even with no room; a message overtaken too far gets the channel to itself", () => {
    const q = new SendQueue(3);
    q.fill(q.hold(1, "r:big"), ["B1", "B2", "B3"]);
    for (let s = 2; s <= 5; s++) q.fill(q.hold(s, `r:${s}`), [`m${s}`]);
    q.ping("p");
    expect(q.next(false)).toBe("p");
    expect(q.next(false)).toBeUndefined();
    expect(drain(q)).toEqual(["m2", "m3", "m4", "B1", "B2", "B3", "m5"]);
  });

  test("a lagging message that is still being sealed holds the others back", () => {
    const q = new SendQueue(1);
    const big = q.hold(1, "r:big");
    q.fill(q.hold(2, "r:a"), ["a"]); q.fill(q.hold(3, "r:b"), ["b"]);
    expect(q.next()).toBe("a");
    expect(q.next()).toBeUndefined();
    q.fill(big, ["B"]);
    expect(drain(q)).toEqual(["B", "b"]);
  });
});
