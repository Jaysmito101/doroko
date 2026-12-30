import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentUsage } from "../shared/agentusage.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-usage-")), saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
for (const k of Object.keys(saved)) process.env[k] = tmp;
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});
const { configDir } = await import("./paths.ts"), file = join(configDir(), "agent-usage.json");
const quota: AgentUsage = { id: "codex", name: "OpenAI Codex", installed: true, checkedAt: Date.now(), kind: "quota", summary: "Account quota", windows: [{ label: "Weekly", usedPercent: 12 }] };
mkdirSync(configDir(), { recursive: true }); writeFileSync(file, JSON.stringify([quota, { id: "someone-else", windows: [], checkedAt: 1 }, 7]));
const U = await import("./agentusage.ts"), min = 60_000;

test("the windows of Claude Code's report have steady names and a real reset time", () => {
  const w = U.textWindows("Current session: 82% used · 3h 14m of 5h · resets Dec 31, 2:20am (Asia/Kolkata)\nCurrent week (all models): 42% used · day 3 of 7 · resets Jan 4, 2027, 4:30pm (Asia/Kolkata)\nCurrent session: 5% used");
  expect(w.map((x) => [x.label, x.usedPercent])).toEqual([["Current session", 82], ["Current week (all models)", 42], ["Current session", 5]]);
  expect(w[1]!.resetsAt).toBe(Date.parse("2027-01-04T11:00:00Z"));
});

test("an account is what the CLI says about it, without ids or anything secret", () => {
  const status = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "a@example.com", orgId: "org-1", subscriptionType: "max", token: "sk-secret" };
  const a = U.claudeAccount(status)!;
  expect(a).toEqual({ key: a.key!, name: "a@example.com", plan: "Max" });
  expect(U.claudeAccount({ ...status })!.key).toBe(a.key!); // the same on another device
  expect(U.claudeAccount({ ...status, orgId: "org-2" })!.key).not.toBe(a.key!);
  expect(U.claudeAccount({ loggedIn: false })).toBeUndefined();
  expect(U.claudeAccount({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })).toEqual({ method: "API key" });
  const c = U.codexAccount({ account: { type: "chatgpt", email: "a@example.com", planType: "plus" }, workspaceRouting: { chatgptAccountId: "acct-9" } })!;
  expect(c).toEqual({ key: c.key!, name: "a@example.com", plan: "Plus" }); expect(JSON.stringify([a, c])).not.toMatch(/org-1|acct-9|secret/);
  expect(U.codexAccount({ account: null })).toBeUndefined();
  expect(U.openCodeAccount("┌  Credentials\n│\n●  OpenAI oauth\n│\n●  OpenRouter api\n│\n└  2 credentials")).toEqual({ method: "OpenAI, OpenRouter" });
});

test("a failed check keeps what was known", () => {
  const bad: AgentUsage = { ...quota, checkedAt: quota.checkedAt + 1000, kind: "error", summary: "offline", windows: [] };
  expect(U.merged(quota, bad)).toEqual({ ...quota, failed: { at: bad.checkedAt, why: "offline" } });
  expect(U.merged(undefined, bad)).toBe(bad);
  expect(U.merged(U.merged(quota, bad), { ...quota, checkedAt: 5 }).failed).toBeUndefined();
});

test("it looks more often while the device is in use, and less after each failure", () => {
  expect(U.lookAgainAfter("codex", true, 0)).toBe(5 * min); expect(U.lookAgainAfter("codex", false, 0)).toBe(30 * min);
  expect(U.lookAgainAfter("opencode", true, 0)).toBe(30 * min); expect(U.lookAgainAfter("codex", true, 2)).toBe(20 * min); expect(U.lookAgainAfter("codex", true, 99)).toBeLessThanOrEqual(4 * 60 * min);
});

test("the last answer survives a restart and is given at once", async () => {
  expect(await U.shownUsage("codex")).toEqual([quota]); // from the file; nothing was started, as it is fresh
  expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(3); // and nothing was read, so nothing was written
});
