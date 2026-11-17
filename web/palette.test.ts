import { expect, test } from "bun:test";
import { rankTargets } from "./palette.ts";

const items = [
  { label: "Devices" }, { label: "Account" }, { label: "Git", hint: "demo-app · Narya" }, { label: "Files", hint: "demo-app · Narya" }, { label: "Daemon log", hint: "Narya" },
];

test("an empty query keeps everything in order", () => { expect(rankTargets(items, "  ")).toEqual(items); });
test("every word must match, in the label or the hint", () => {
  expect(rankTargets(items, "git demo").map((i) => i.label)).toEqual(["Git"]);
  expect(rankTargets(items, "narya").map((i) => i.label)).toEqual(["Git", "Files", "Daemon log"]);
  expect(rankTargets(items, "zzz")).toEqual([]);
});
test("a label that starts with the query comes before one that only contains it", () => {
  expect(rankTargets([{ label: "My devices" }, { label: "Devices" }], "dev").map((i) => i.label)).toEqual(["Devices", "My devices"]);
});
