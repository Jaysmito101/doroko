import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentUsage, AgentUsageWindow } from "../shared/agentusage.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-unotes-")), saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
for (const k of Object.keys(saved)) process.env[k] = tmp;
const { configDir } = await import("./paths.ts"); mkdirSync(configDir(), { recursive: true });
const { _know } = await import("./agentusage.ts"), { forgetUsage, stepOf, usageNote, usedUpAt } = await import("./usagenotes.ts"), bridge = await import("./bridge/index.ts"), cli = await import("./policycli.ts"), { agentPolicy } = await import("./policy.ts");
afterAll(() => {
  bridge._reset();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});
const H = 3600_000;
const know = (id: string, windows: AgentUsageWindow[], more: Partial<AgentUsage> = {}) => _know({ id, name: id, installed: true, checkedAt: Date.now(), kind: "quota", summary: "", windows, ...more });
const claude = (session: number, week = 42, more: Partial<AgentUsage> = {}) => know("claude-code", [{ label: "Current session", usedPercent: session, resetsAt: Date.now() + 2 * H }, { label: "Current week (all models)", usedPercent: week, resetsAt: Date.now() + 90 * H }], more);

test("the steps", () => {
  expect([0, 9, 10, 57, 89, 90, 94, 95, 99, 100].map((n) => stepOf(n, 10))).toEqual([0, 0, 10, 50, 80, 90, 90, 95, 95, 100]);
  expect([20, 60, 92].map((n) => stepOf(n, 25))).toEqual([0, 50, 90]);
});

test("a conversation is told once per step, with every limit, and each conversation on its own", () => {
  claude(52);
  const first = usageNote("a", "claude-code");
  expect(first).toContain("Current session 52% used, starts anew in 2h"); expect(first).toContain("Current week (all models) 42% used"); expect(first).toContain("Plan the size");
  expect(usageNote("a", "claude-code")).toBe(""); claude(58); expect(usageNote("a", "claude-code")).toBe("");
  claude(61); expect(usageNote("a", "claude-code")).toContain("61% used"); expect(usageNote("b", "claude-code")).toContain("61% used");
  claude(60); expect(usageNote("a", "claude-code")).toBe(""); // a reading a little lower is no news, and neither is the way back
  claude(62); expect(usageNote("a", "claude-code")).toBe("");
  forgetUsage("a"); expect(usageNote("a", "claude-code")).toContain("62% used"); // a new session heard nothing yet
});

test("near the end it says so, and what else has room; and when the limit starts anew", () => {
  know("codex", [{ label: "5 hours", usedPercent: 4 }, { label: "Weekly", usedPercent: 12 }]);
  claude(83); const n = usageNote("c", "claude-code"); expect(n).toContain("Not much is left"); expect(n).toContain("OpenAI Codex: 5 hours 4%, Weekly 12%");
  claude(96); expect(usageNote("c", "claude-code")).toContain("Hardly anything is left");
  claude(3); expect(usageNote("c", "claude-code")).toContain("There is room again"); expect(usageNote("c", "claude-code")).toBe("");
  know("claude-code", [{ label: "Current session", usedPercent: 97, resetsAt: Date.now() - 1000 }]); expect(usageNote("d", "claude-code")).toBe(""); // it began anew since it was read
});

test("nothing old, nothing unknown, and only as often as the owner wants", async () => {
  claude(70, 42, { checkedAt: Date.now() - 2 * H }); expect(usageNote("e", "claude-code")).toBe("");
  expect(usageNote("e", "antigravity")).toBe("");
  claude(70); expect(usageNote("e", "claude-code", Date.now(), 0)).toBe("");
  expect(agentPolicy().usageEvery).toBe(10); cli.setKey("agents.usageEvery", "0"); await Bun.sleep(600); expect(agentPolicy().usageEvery).toBe(0); expect(usageNote("e", "claude-code")).toBe("");
  expect(() => cli.setKey("agents.usageEvery", "51")).toThrow(/0 to 50/); cli.setKey("agents.usageEvery", "10"); await Bun.sleep(600);
});

test("how long it lasts at this pace", () => {
  const now = Date.now(), w = (usedPercent: number, left: number) => ({ label: "Current session", usedPercent, resetsAt: now + left * H });
  expect(Math.round((usedUpAt(w(80, 3), now)! - now) / 60_000)).toBe(30); // 80% in 2 hours
  expect(usedUpAt(w(30, 1), now)).toBeUndefined(); // it lasts until the window begins anew
  expect(usedUpAt(w(80, 4.9), now)).toBeUndefined(); // too early to tell
});

test("the bridge tells it in the middle of the work: beside a tool's answer, and to Claude Code before its next tool", async () => {
  claude(52, 42, { version: "2.1.355" });
  const br = bridge.open({ mode: "chat", ws: "w1", cwd: tmp, agent: "claude-code", owner: "f" });
  const post = (path: string, body: unknown, token = br.token) => fetch(br.url + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const news = async (body: object = { tool_name: "Bash" }) => (await post("/news", body)).json() as Promise<any>;
  const tool = async () => ((await (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "doroko", arguments: {} } })).json()) as any).result.content as { text: string }[];
  expect(await news({ tool_name: "Bash", agent_id: "helper" })).toEqual({});
  expect((await news()).hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", additionalContext: expect.stringContaining("52% used") });
  expect(await news()).toEqual({}); expect(await tool()).toHaveLength(1);
  claude(71, 42, { version: "2.1.355" }); expect((await tool())[1]!.text).toContain("71% used"); expect(await news()).toEqual({});
  expect((await post("/news", {}, "x".repeat(43))).status).toBe(401);
  const more = br.claudeNews(); expect(more[0]).toBe("--settings"); expect(more[1]).toContain("/news"); expect(more[1]).not.toContain(br.token);
  claude(71, 42, { version: "2.0.10" }); expect(br.claudeNews()).toEqual([]); // too old to know such hooks
});

test("what the session has for its agent goes the same way, to Codex over its own connection", async () => {
  let has = "The person wants spaces."; know("codex", []);
  const br = bridge.open({ mode: "chat", ws: "w1", cwd: tmp, agent: "codex", owner: "news", hooks: { news: () => { const x = has; has = ""; return x; } } });
  const ask = async (args: object) => ((await (await fetch(br.url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${br.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "doroko", arguments: args } }) })).json()) as any).result.content as { text: string }[];
  expect(JSON.parse((await ask({ path: "news" }))[0]!.text)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "The person wants spaces." } }); expect(JSON.parse((await ask({ path: "news" }))[0]!.text)).toEqual({});
  has = "And tests."; expect((await ask({}))[1]!.text).toBe("And tests."); expect(await ask({})).toHaveLength(1);
  expect(br.codexNews()).toEqual([]); // version unknown: an older one would refuse to start
  know("codex", [], { version: "0.176.9" }); expect(br.codexNews()).toEqual([]);
  know("codex", [], { version: "0.177.0" }); expect(br.codexNews().join(" ")).toContain('input={path="news"}'); expect(br.codexNews().join(" ")).not.toContain(br.token);
  br.close();
});
