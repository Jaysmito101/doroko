import { expect, test } from "bun:test";
import { commitSystem, completePrompt, fit, fitDiff, inserted, messageOf } from "./assist.ts";
import { validateRpc } from "./rpc.ts";

test("only what is between the marks is taken", () => {
  expect(inserted("Sure!\n<insert>a(b)</insert> hope it helps")).toBe("a(b)");
  expect(inserted("<insert>\n```ts\nx = 1;\n```\n</insert>")).toBe("x = 1;");
  expect(inserted("<insert>cut of")).toBe("cut of");
  expect(inserted("(the function is incomplete)")).toBe("");
});
test("what stands around the cursor is not written twice", () => {
  expect(fit("const a = b;", "x\n  ", "\n}", "block")).toBe("const a = b;");
  expect(fit("  const a = b;", "x\n  ", "\n}", "block")).toBe("const a = b;");
  expect(fit("const a = 1;", "const a", "\n", "block")).toBe(" = 1;");
  expect(fit("b);", "call(a, ", ");\nnext();", "block")).toBe("b");
  expect(fit("f(b)", "call(", ");", "block")).toBe("f(b)");
  expect(fit("return 1;\n}\n\nfunction more() {", "function f() {\n  ", "\n}\n", "block")).toBe("return 1;");
  expect(fit("if (a) {\n    b();\n  }", "function f() {\n  ", "\n}\n", "block")).toBe("if (a) {\n    b();\n  }");
  expect(fit("a();\n  b();\n  c();", "{\n  ", "\n  b();\n  c();\n}", "block")).toBe("a();");
  expect(fit("a\nb\nc", "", "", "line")).toBe("a");
  expect(fit("  \n ", "", "", "block")).toBe("");
});
test("the prompt marks the cursor and names every piece", () => {
  expect(completePrompt({ path: "a.ts", lang: "typescript", before: "let x = ", after: ";\n" }, [{ what: "Open file", path: "b.ts", text: "y\n\n" }])).toBe("## Open file: b.ts\ny\n\n## The file: a.ts (typescript)\nlet x = <CURSOR>;\n");
});
test("a commit message comes without trailers, and the person's rules go along", () => {
  expect(messageOf("Here:\n<message>\nfix: a\n\nBecause b.\n\n🤖 Generated with X\nCo-Authored-By: Somebody <a@b.c>\n</message>")).toBe("fix: a\n\nBecause b.");
  expect(messageOf("I cannot")).toBe("");
  expect(commitSystem("In German")).toEndWith("which come first:\nIn German");
});
test("one big file does not push the others out of a diff", () => {
  const one = (f: string, n: number) => `diff --git a/${f} b/${f}\n${"+line\n".repeat(n)}`, all = one("big", 5000) + one("small", 5), r = fitDiff(all, 3000);
  expect(r.cut).toEqual(["big"]); expect(r.text).toContain(one("small", 5)); expect(r.text.length).toBeLessThan(3200);
  expect(fitDiff(all, 1e6)).toEqual({ text: all, cut: [] });
});
test("requests are checked", () => {
  const ok = { id: "0123456789abcdef", root: "C:\\x", agent: "codex", path: "a/b.ts", lang: "typescript", before: "a", after: "", length: "block", more: [{ what: "Recent edits", text: "x" }] };
  expect(validateRpc("assist.complete", ok)).toEqual(ok);
  for (const bad of [{ agent: "bash" }, { model: "--x" }, { model: "a b" }, { effort: "low; x" }, { path: "../x" }, { length: "toString" }, { before: "a".repeat(20_001) }, { more: [{ what: "a", path: "/etc/passwd", text: "" }] }, { id: "x" }]) expect([bad, validateRpc("assist.complete", { ...ok, ...bad })]).toEqual([bad, null]);
  expect(validateRpc("assist.commit", { id: ok.id, root: "/x", agent: "codex", draft: "", rules: "" })).toMatchObject({ history: 15 });
});
