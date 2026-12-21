import { expect, test } from "bun:test";
import { FRAME_CHARS, Reassembler, toFrames, validIceServers } from "./rtcrpc.ts";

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
