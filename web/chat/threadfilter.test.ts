import { expect, test } from "bun:test";
import type { TreeNode } from "../../shared/agentchat.ts";
import { countShows, everyone, rowsOf, type Pick } from "./threadfilter.ts";

const ann = { id: "a", name: "Ann", emoji: "", hue: 0, v: 1 }, ben = { ...ann, id: "b", name: "Ben" };
const node = (id: string, depth: number, more: Partial<TreeNode> = {}): TreeNode => ({ id, depth, title: id, turns: 1, running: false, updatedAt: 1, ...more });
const nodes = [node("main", 0, { turns: 9, at: 50 }), node("x", 1, { parent: "main", at: 10, resolved: { at: 1 }, people: [ann] }), node("y", 2, { parent: "x", at: 90, turns: 4, people: [ben, ann] }), node("z", 1, { parent: "main", at: 70, running: true, waiting: true, people: [ben] })];
const rows = (p: Partial<Pick> = {}) => rowsOf(nodes, { show: "all", who: "", sort: "tree", searching: false, closed: new Set(), ...p }, (n) => n.id === "y");
const ids = (p?: Partial<Pick>) => rows(p).map((r) => (r.way ? "(" + r.n.id + ")" : r.n.id));

test("the panel shows what was asked for, with the threads above it when it is a tree", () => {
  expect(ids()).toEqual(["main", "x", "y", "z"]); expect(ids({ show: "new" })).toEqual(["(main)", "(x)", "y"]); expect(ids({ show: "ask" })).toEqual(["(main)", "z"]); expect(ids({ show: "run" })).toEqual([]);
  expect(ids({ show: "done" })).toEqual(["(main)", "x"]); expect(ids({ who: "b", show: "open" })).toEqual(["(main)", "(x)", "y", "z"]);
  expect(ids({ sort: "latest" })).toEqual(["y", "z", "main", "x"]); expect(ids({ sort: "replies", who: "a" })).toEqual(["y", "x"]);
  expect(countShows(nodes, (n) => n.id === "y")).toEqual({ all: 4, ask: 1, new: 1, run: 0, open: 3, done: 1 }); expect(everyone(nodes).map((p) => p.name)).toEqual(["Ann", "Ben"]);
  expect(nodes.map((n) => n.id)).toEqual(["main", "x", "y", "z"]); // sorting leaves the tree alone
});

test("a folded thread says how many it hides; a search looks inside it", () => {
  const closed = new Set(["x"]); expect(rows({ closed }).map((r) => [r.n.id, r.folded])).toEqual([["main", undefined], ["x", 1], ["z", undefined]]);
  expect(rows({ closed: new Set(["main"]) }).map((r) => [r.n.id, r.folded])).toEqual([["main", 3]]); expect(rows({ closed: new Set(["y"]) })).toHaveLength(4);
  const found = nodes.map((n) => n.id === "y" ? { ...n, match: true as const } : n);
  expect(rowsOf(found, { show: "all", who: "", sort: "tree", searching: true, closed }, () => false).map((r) => r.n.id)).toEqual(["main", "x", "y"]);
});
