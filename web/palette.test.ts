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

import { pushRecent, readRecent, type Target } from "./palette.ts";
const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }; };
const t = (id: string, hash = "#/d/x"): Target => ({ id, label: id, icon: "folder", hash });

test("recent places: newest first, no duplicates, at most six", () => {
  const s = store();
  for (const id of ["a", "b", "c", "a", "d", "e", "f", "g"]) pushRecent(t(id), s);
  expect(readRecent(s).map((x) => x.id)).toEqual(["g", "f", "e", "d", "a", "c"]);
});
test("a damaged or hostile saved list is ignored, and only in-app addresses are kept", () => {
  const bad = { getItem: () => JSON.stringify([{ id: "x", label: "x", icon: "folder", hash: "javascript:alert(1)" }, { id: 1 }, null, t("ok")]) };
  expect(readRecent(bad).map((x) => x.id)).toEqual(["ok"]);
  expect(readRecent({ getItem: () => "{not json" })).toEqual([]);
  expect(readRecent(undefined)).toEqual([]);
});
