import { expect, test } from "bun:test";
import { FrameAssembler, isTap, keyMessage, modsOf, toPage, wheelPixels } from "./browserlib.ts";

const b64 = (s: string) => btoa(s);

test("a frame is put back together from its chunks, in any order, and a newer frame drops an unfinished older one", () => {
  const a = new FrameAssembler();
  expect(a.add({ f: 1, i: 1, n: 2, d: b64("world") })).toBeNull();
  const done = a.add({ f: 1, i: 0, n: 2, d: b64("hello ") });
  expect(new TextDecoder().decode(done!)).toBe("hello world");
  expect(a.add({ f: 2, i: 0, n: 3, d: b64("a") })).toBeNull();
  expect(a.add({ f: 3, i: 0, n: 1, d: b64("new") })!.length).toBe(3);           // frame 2 never finished: frame 3 wins
  expect(a.add({ f: 2, i: 1, n: 3, d: b64("b") })).toBeNull();                    // a late chunk of the dropped frame is ignored
});

test("malformed or repeated chunks are ignored, never trusted", () => {
  const a = new FrameAssembler();
  for (const bad of [{ f: 1, i: 0, n: 0, d: "AA==" }, { f: 1, i: 5, n: 2, d: "AA==" }, { f: 1, i: -1, n: 2, d: "AA==" }, { f: 1, i: 0, n: 9999, d: "AA==" }, { f: 1.5, i: 0, n: 1, d: "AA==" }, { f: 1, i: 0, n: 1, d: "!!!" }, { f: 1, i: 0, n: 1, d: 5 as any }]) expect(a.add(bad)).toBeNull();
  expect(a.add({ f: 7, i: 0, n: 2, d: b64("x") })).toBeNull();
  expect(a.add({ f: 7, i: 0, n: 2, d: b64("x") })).toBeNull();                    // the same chunk twice does not finish the frame
  expect(a.add({ f: 7, i: 0, n: 3, d: b64("y") })).toBeNull();                    // a different chunk count for the same frame is refused
});

test("pointer positions map onto the remote page, clamped to it", () => {
  expect(toPage(200, 100, { w: 400, h: 200 }, { w: 1000, h: 500 })).toEqual({ x: 500, y: 250 });
  expect(toPage(-5, 9999, { w: 400, h: 200 }, { w: 1000, h: 500 })).toEqual({ x: 0, y: 499 });
  expect(toPage(1, 1, { w: 0, h: 0 }, { w: 10, h: 10 })).toBeNull();
});

test("modifiers, wheel units and keys", () => {
  expect(modsOf({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: true })).toBe(9);
  expect(modsOf({ altKey: false, ctrlKey: true, metaKey: true, shiftKey: false })).toBe(6);
  expect(wheelPixels({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 800)).toEqual({ dx: 0, dy: 48 });
  expect(wheelPixels({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 800)).toEqual({ dx: 0, dy: 800 });
  expect(wheelPixels({ deltaX: 0, deltaY: 99999, deltaMode: 0 }, 800).dy).toBe(2000);
  const e = { key: "a", code: "KeyA", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  expect(keyMessage(e, true)).toEqual({ k: "key", t: "down", key: "a", code: "KeyA", m: 0 });
  expect(keyMessage(e, false)!.t).toBe("up");
  expect(keyMessage({ ...e, isComposing: true }, true)).toBeNull();               // an input method is composing text: it arrives as text instead
  expect(keyMessage({ ...e, key: "Dead" }, true)).toBeNull();
  expect(keyMessage({ ...e, code: "Key A" }, true)).toBeNull();
  expect(isTap(2, 3, 120)).toBe(true); expect(isTap(40, 0, 100)).toBe(false); expect(isTap(0, 0, 900)).toBe(false);
});
