import { expect, test } from "bun:test";
import { LIMITS, type Block } from "../shared/agentchat.ts";
import { trim, turnBytes } from "./turntrim.ts";

const tool = (id: number, output: number, input = 2) => ({ k: "tool", id: String(id), name: "Bash", input: "i".repeat(input), status: "ok", output: "x".repeat(output) }) as Block;
const outputs = (t: { blocks: Block[] }) => t.blocks.map((b) => b.k === "tool" ? b.output.length : -1);

test("a reply past its limit is shortened, oldest output first, and it ends (it once looped forever here and hung the daemon)", () => {
  const t = { blocks: Array.from({ length: 70 }, (_, i) => tool(i, 4000)) };
  trim(t);
  expect(turnBytes(t)).toBeLessThanOrEqual(LIMITS.turnBytes);
  expect(t.blocks.length).toBe(70);
  expect(outputs(t)[0]).toBe(201);
  expect(outputs(t).at(-1)).toBe(4000);
});
test("with nothing left to shorten the oldest blocks go, but never an open question", () => {
  const ask = { k: "ask", id: "q", question: "Which?", options: [] } as unknown as Block;
  const t = { blocks: [ask, ...Array.from({ length: 200 }, (_, i) => tool(i, 201, 2000))] };
  trim(t);
  expect(turnBytes(t)).toBeLessThanOrEqual(LIMITS.turnBytes);
  expect(t.blocks[0]).toBe(ask);
  expect(t.blocks.at(-1)).toMatchObject({ id: "199" });
});
test("a reply within its limit stays as it is", () => {
  const t = { blocks: [tool(1, 4000), tool(2, 4000)] };
  trim(t);
  expect(outputs(t)).toEqual([4000, 4000]);
});
