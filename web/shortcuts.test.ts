import { expect, test } from "bun:test";
import { chordTarget, isTyping } from "./shortcuts.ts";

const ws = ["d", "dev1", "w", "ws1", "files"];
test("g then f / g / a go to the workspace tabs, only inside a workspace", () => {
  expect(chordTarget("f", ws)).toBe("#/d/dev1/w/ws1/files");
  expect(chordTarget("G", ws)).toBe("#/d/dev1/w/ws1/git");
  expect(chordTarget("a", ws)).toBe("#/d/dev1/w/ws1/agent");
  expect(chordTarget("f", ["account"])).toBeNull();
  expect(chordTarget("g", [])).toBeNull();
});
test("g then d goes to Devices from anywhere; other keys mean nothing", () => {
  expect(chordTarget("d", ["account"])).toBe("#/devices");
  expect(chordTarget("h", ["account"])).toBe("#/");
  expect(chordTarget("c", ws)).toBe("#/calendar");
  expect(chordTarget("x", ws)).toBeNull();
});
test("typing fields are recognised", () => {
  expect(isTyping({ tagName: "TEXTAREA" } as any)).toBe(true);
  expect(isTyping({ tagName: "DIV", isContentEditable: true } as any)).toBe(true);
  expect(isTyping({ tagName: "BUTTON" } as any)).toBe(false);
  expect(isTyping(null)).toBe(false);
});
