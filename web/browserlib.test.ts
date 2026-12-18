import { expect, test } from "bun:test";
import { isTap, keyMessage, modsOf, toPage, wheelPixels } from "./browserlib.ts";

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
