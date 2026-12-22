import { expect, test } from "bun:test";
import { checkStructured, describeAnswer, envLine, parseFormAnswer, parseFormFields, planSections, upsertEnv, validSecretValue } from "./asks.ts";

test("form fields from an agent are checked and normalised; answers are checked against them", () => {
  const fields = parseFormFields([
    { name: "project", label: "Project name", type: "text", required: true },
    { name: "kind", type: "choice", options: ["web", "cli", "web"], default: "web" },
    { name: "features", type: "multi", options: ["auth", "db"] },
    { name: "port", type: "number" },
    { name: "tests", type: "checkbox", required: true },
  ]);
  expect(fields[1]).toEqual({ name: "kind", label: "kind", type: "choice", options: ["web", "cli"], default: "web" });
  expect(fields[4]!.required).toBeUndefined(); // a checkbox is always answered (false when unticked)
  expect(() => parseFormFields([{ name: "a b" }])).toThrow(/identifier/);
  expect(() => parseFormFields([{ name: "x", type: "choice" }])).toThrow(/options/);
  expect(() => parseFormFields([{ name: "x" }, { name: "x" }])).toThrow(/twice/);
  expect(() => parseFormFields(Array.from({ length: 13 }, (_, i) => ({ name: "f" + i })))).toThrow(/at most/);
  expect(parseFormAnswer(fields, JSON.stringify({ project: " demo ", kind: "cli", features: ["db", "db"], port: "8080" })))
    .toEqual({ project: "demo", kind: "cli", features: ["db"], port: 8080, tests: false });
  expect(() => parseFormAnswer(fields, JSON.stringify({ kind: "cli" }))).toThrow(/required/);
  expect(() => parseFormAnswer(fields, JSON.stringify({ project: "a", kind: "mobile" }))).toThrow(/choices/);
  expect(() => parseFormAnswer(fields, "not json")).toThrow(/JSON/);
});

test("a plan is split into the parts comments can point at; comments must point at one of them", () => {
  const md = "# Goal\nShip it\n\n1. First\n2. Second\n   more about second\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |";
  const s = planSections(md);
  expect(s).toEqual(["# Goal", "Ship it", "1. First", "2. Second\n   more about second", "```ts\nconst a = 1;\n\nconst b = 2;\n```", "| a | b |\n|---|---|\n| 1 | 2 |"]);
  const ok = checkStructured({ kind: "plan", markdown: md }, JSON.stringify({ decision: "changes", note: "tighter", comments: [{ block: 2, quote: "1. First", text: "split this" }, { text: "general" }] }));
  expect(ok.value).toEqual({ decision: "changes", note: "tighter", comments: [{ block: 2, quote: "1. First", text: "split this" }, { text: "general" }] });
  expect(() => checkStructured({ kind: "plan", markdown: md }, JSON.stringify({ decision: "approve", comments: [{ block: 99, text: "x" }] }))).toThrow(/does not exist/);
  expect(() => checkStructured({ kind: "plan", markdown: md }, JSON.stringify({ decision: "maybe" }))).toThrow(/decision/);
  expect(describeAnswer("plan", "P", ok.value)).toContain('On "1. First"');
});

test("review comments must be on a file in the review, on a real line and side", () => {
  const a = { kind: "review" as const, files: ["src/a.ts"] };
  expect(checkStructured(a, JSON.stringify({ decision: "approve", comments: [{ file: "src/a.ts", line: 3, side: "after", text: "nice" }] })).value)
    .toEqual({ decision: "approve", comments: [{ file: "src/a.ts", line: 3, side: "after", text: "nice" }] });
  expect(() => checkStructured(a, JSON.stringify({ decision: "approve", comments: [{ file: "other.ts", line: 3, side: "after", text: "x" }] }))).toThrow(/not in this review/);
  expect(() => checkStructured(a, JSON.stringify({ decision: "approve", comments: [{ file: "src/a.ts", line: 0, side: "after", text: "x" }] }))).toThrow(/line/);
  expect(() => checkStructured(a, JSON.stringify({ decision: "approve", comments: Array.from({ length: 41 }, () => ({ file: "src/a.ts", line: 1, side: "after", text: "x" })) }))).toThrow(/at most/);
  expect(() => checkStructured({ kind: "secret" }, "{}")).toThrow();
});

test("env files: a secret replaces its line (once), keeps everything else, and is quoted when it must be", () => {
  expect(envLine("A", "plain-value_1")).toBe("A=plain-value_1");
  expect(envLine("A", 'has space "and" $dollar\\')).toBe('A="has space \\"and\\" \\$dollar\\\\"');
  expect(upsertEnv("", "KEY", "v")).toBe("KEY=v\n");
  expect(upsertEnv("# c\nKEY=old\nOTHER=1\nexport KEY=again\n", "KEY", "new")).toBe("# c\nKEY=new\nOTHER=1\n");
  expect(upsertEnv("OTHER=1", "KEY", "v")).toBe("OTHER=1\nKEY=v\n");
  expect(upsertEnv("KEYS=1\n", "KEY", "v")).toBe("KEYS=1\nKEY=v\n"); // a longer name is not the same variable
  expect(validSecretValue("line\nbreak")).toBeNull();
  expect(validSecretValue("")).toBeNull();
  expect(validSecretValue("sk-123")).toBe("sk-123");
});
