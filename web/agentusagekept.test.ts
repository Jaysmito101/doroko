import { expect, test } from "bun:test";
import type { AgentUsage } from "../shared/agentusage.ts";
import { resetIn, startedAnew } from "./agentusage.tsx";
import { byAccount } from "./agentusagekept.ts";

const u = (id: string, checkedAt: number, key?: string, more: Partial<AgentUsage> = {}): AgentUsage => ({ id, name: id, installed: true, checkedAt, kind: "quota", summary: "", windows: [], ...(key ? { account: { key } } : {}), ...more });

test("one account on two devices is shown once, with its latest reading", () => {
  const g = byAccount([{ id: "pc", list: [u("codex", 10, "a"), u("claude-code", 10, "b")] }, { id: "mac", list: [u("codex", 20, "a"), u("claude-code", 20, "c"), u("opencode", 20), u("antigravity", 5, undefined, { installed: false })] }, { id: "new" }]);
  expect(g.map((x) => [x.usage.id, x.usage.checkedAt, x.on.map((o) => o.dev).join()])).toEqual([["claude-code", 10, "pc"], ["claude-code", 20, "mac"], ["codex", 20, "pc,mac"], ["opencode", 20, "mac"]]);
});

test("a window that has reset since it was read says nothing about now", () => {
  expect(startedAnew({ label: "", usedPercent: 90, resetsAt: 100 }, 50, 150)).toBe(true);
  expect(startedAnew({ label: "", usedPercent: 90, resetsAt: 200 }, 50, 150)).toBe(false);
  expect(startedAnew({ label: "", usedPercent: 90 }, 50, 150)).toBe(false);
  expect([resetIn(130 * 60_000, 0), resetIn(60 * 60_000, 0), resetIn(5 * 60_000, 0)]).toEqual(["in 2h 10m", "in 1h", "in 5m"]);
});
