import { expect, test } from "bun:test";
import { Edits, goodSpot, pauseAfter, related, rest, words } from "./context.ts";

test("it asks by itself only where something was begun", () => {
  for (const [b, a] of [["const total = ", ""], ["function f() {\n  ", "\n}"], ["call(", ")"], ["// add two numbers\n", ""], ["a();\n", ""], ["def f():\n    ", ""]]) expect([b, goodSpot(b!, a!)]).toEqual([b, true]);
  for (const [b, a] of [["", ""], ["con", "st x"], ["a = b", " + c;"], ["done();", ""], ["a();\n\n\n", ""], ["}", ""]]) expect([b, goodSpot(b!, a!)]).toEqual([b, false]);
});
test("typing along keeps the suggestion, also when the editor closes a bracket, anything else drops it", () => {
  const g = { uri: "u", before: "let a = ", after: "\n", text: "sum(b, c);", n: 1 }, r = (before: string, after = "\n", uri = "u") => rest(g, { uri, before, after });
  expect(r("let a = su")).toEqual({ text: "m(b, c);", over: 0 }); expect(r("let a = ")).toEqual({ text: "sum(b, c);", over: 0 });
  expect(r("let a = sum(", ")\n")).toEqual({ text: "b, c);", over: 1 }); expect(r("let a = sum(", "]\n")).toBeNull();
  for (const [b, a, u] of [["let a = x"], ["let a = ", "\n", "v"], ["let a"], ["let a = ", ")\n"], ["let a = s", "!\n"]] as [string, string?, string?][]) expect(r(b, a, u)).toBeNull();
});
test("of another file it takes the part that has to do with it", () => {
  const file = [...Array(60).fill("nothing here"), "export function readInvoice(customer) {", "  return invoices.get(customer);", "}", ...Array(60).fill("nor here")].join("\n"), r = related(file, words("const x = readInvoice(customer)"))!;
  expect(r.text).toContain("readInvoice"); expect(r.text.split("\n")).toHaveLength(24);
  expect(related(file, words("const return zebra"))).toBeNull();
});
test("recent edits say what was and what is, close ones as one", () => {
  const e = new Edits(); e.see("a", "one\ntwo\n" + "x\n".repeat(20) + "end"); const t = (o: string, z: string) => `one\n${o}\n` + "x\n".repeat(20) + z;
  e.note("a", 1, t("tw", "end"), 1000); e.note("a", 1, t("2", "end"), 2000); e.note("a", 22, t("2", "END"), 3000);
  expect(e.recent(5, 4000).map((x) => x.text)).toEqual(["line 23\n- end\n+ END", "line 2\n- two\n+ 2"]);
  expect(e.recent(5, 3600_000)).toEqual([]);
});
test("after failures it waits longer each time", () => expect([0, 1, 2, 9].map(pauseAfter)).toEqual([0, 15_000, 30_000, 600_000]));
