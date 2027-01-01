import { expect, test } from "bun:test";
import { Edits, goodSpot, pauseAfter, related, rest, words } from "./context.ts";

test("it asks by itself only where something was begun", () => {
  for (const [b, a] of [["const total = ", ""], ["function f() {\n  ", "\n}"], ["call(", ")"], ["// add two numbers\n", ""], ["a();\n", ""], ["def f():\n    ", ""]]) expect([b, goodSpot(b!, a!)]).toEqual([b, true]);
  for (const [b, a] of [["", ""], ["con", "st x"], ["a = b", " + c;"], ["done();", ""], ["a();\n\n\n", ""], ["}", ""]]) expect([b, goodSpot(b!, a!)]).toEqual([b, false]);
});
test("typing along keeps the suggestion, anything else drops it", () => {
  const g = { uri: "u", before: "let a = ", after: "\n", text: "sum(b, c);", n: 1 };
  expect(rest(g, "u", "let a = su", "\n")).toBe("m(b, c);");
  expect(rest(g, "u", "let a = ", "\n")).toBe("sum(b, c);");
  for (const [u, b, a] of [["u", "let a = x", "\n"], ["v", "let a = ", "\n"], ["u", "let a", "\n"], ["u", "let a = ", ")\n"]] as const) expect(rest(g, u, b, a)).toBeNull();
});
test("of another file it takes the part that has to do with it", () => {
  const file = [...Array(60).fill("nothing here"), "export function readInvoice(customer) {", "  return invoices.get(customer);", "}", ...Array(60).fill("nor here")].join("\n"), r = related(file, words("const x = readInvoice(customer)"))!;
  expect(r.text).toContain("readInvoice"); expect(r.text.split("\n")).toHaveLength(24);
  expect(related(file, words("const return zebra"))).toBeNull();
});
test("recent edits: close ones are one, and not what is shown anyway", () => {
  const e = new Edits(); e.note("a", 10, 1); e.note("a", 13, 2); e.note("b", 5, 3); e.note("a", 90, 4);
  expect(e.recent({ file: "a", from: 80, to: 100 }, 5, 5).map((x) => [x.file, x.line])).toEqual([["b", 5], ["a", 13]]);
  expect(e.recent({ file: "c", from: 0, to: 0 }, 5, 3600_000)).toEqual([]);
});
test("after failures it waits longer each time", () => expect([0, 1, 2, 9].map(pauseAfter)).toEqual([0, 15_000, 30_000, 600_000]));
