import { expect, test } from "bun:test";
import type { InboxItem } from "../shared/bridge.ts";
import { groupNotices, namesOf } from "./inbox.tsx";

let n = 100;
const item = (x: Partial<InboxItem>): InboxItem => ({ id: n--, dev: "d", device: "PC", ws: "w", thread: "a", kind: "reply", level: "success", title: "x", body: "", ts: 0, read: false, ...x });
const who = (name: string) => ({ id: name, name, emoji: "", hue: 0, v: 1 });

test("one row per chat, and every open question on its own", () => {
  const { needs, updates } = groupNotices([
    item({ who: who("Tom") }), item({ kind: "ask", level: "warn", ask: "q1" }), item({ kind: "ask", level: "warn", ask: "q2" }),
    item({ who: who("Aqua"), read: true }), item({ thread: "b" }), item({ kind: "ask", ask: "q3", read: true }), item({ thread: "c", level: "error" }), item({ dev: "d2" }),
  ]);
  expect(needs.map((g) => g.key)).toEqual(["ask:q1", "ask:q2", "d:c"]);
  expect(updates.map((g) => [g.key, g.items.length, g.unread])).toEqual([["d:a", 3, 1], ["d:b", 1, 1], ["d2:a", 1, 1]]);
});
test("names", () => {
  expect(namesOf([item({ who: who("Tom") }), item({ who: who("Tom") })])).toBe("Tom");
  expect(namesOf(["Tom", "Aqua"].map((x) => item({ who: who(x) })))).toBe("Tom and Aqua");
  expect(namesOf(["Tom", "Aqua", "Zib"].map((x) => item({ who: who(x) })))).toBe("Tom and 2 others");
});
