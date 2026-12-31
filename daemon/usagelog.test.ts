import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-usage-")), was = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
process.env.XDG_CONFIG_HOME = process.env.LOCALAPPDATA = process.env.XDG_CACHE_HOME = tmp;
const U = await import("./usagelog.ts"), { threads } = await import("./chatstate.ts"), { behind } = await import("./personaengine.ts"), { configDir } = await import("./paths.ts"), { validateRpc } = await import("../shared/rpc.ts") as any;
afterAll(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; threads.clear(); rmSync(tmp, { recursive: true, force: true }); });
const log = { info() {}, warn() {}, error() {} } as any, H = 3600_000, now = Date.now(), file = () => readFileSync(join(configDir(), "usage-log.jsonl"), "utf8").trim().split("\n");
const turn = (id: string, ago: number, usage: any, more = {}): any => ({ id, prompt: "secret words", startedAt: now - ago, endedAt: now - ago, state: "done", blocks: [], usage, ...more });
const chat = (id: string, agent: string, turnList: any[], more = {}): any => { const t = { id, ws: "w", title: "Chat " + id, agent, turnList, ...more }; threads.set(id, t as any); return t; };
const sum = (h: any, who: string) => h.days.filter((d: any) => d.who === who).reduce((n: any, d: any) => ({ tokens: n.tokens + d.input + d.output, cost: n.cost + d.cost, unpriced: n.unpriced + d.unpriced, replies: n.replies + d.replies }), { tokens: 0, cost: 0, unpriced: 0, replies: 0 });

test("earlier replies are counted once: chats, agents and their workers, not the copies in other chats", () => {
  chat("a", "claude-code", [turn("1", H, { input: 100, output: 50, cached: 9000, cost: .5 }, { model: "opus" }), turn("2", 40 * 24 * H, { input: 1, output: 1, cost: .1 }), turn("copy", H, { input: 7, output: 7 }, { guest: true }), turn("old", H, { input: 7, output: 7 }, { imported: true }), turn("now", H, { input: 7, output: 7 }, { state: "running" }), turn("none", H, undefined)]);
  chat("d", "codex", [turn("3", H, { input: 1e6, output: 1e5, cached: 1e7 }, { model: "gpt-6-luna" })], { desk: { persona: "p".repeat(16) } }); chat("w", "codex", [turn("4", H, { input: 10, output: 5 }, { model: "who-knows" })], { helper: { persona: "p".repeat(16) } });
  U.catchUp(log); U.catchUp(log); expect(file()).toHaveLength(4); expect(file().join()).not.toContain("secret"); expect(file().join()).not.toContain("Chat a");
  const h = U.history(0, now); expect(sum(h, "chats")).toEqual({ tokens: 152, cost: .6, unpriced: 0, replies: 2 }); expect(sum(h, "p".repeat(16))).toEqual({ tokens: 1.1e6 + 15, cost: .1 + .05 + .1, unpriced: 15, replies: 2 }); // the listed price, and none for a model nobody lists
  expect(h.chats[7]).toMatchObject([{ thread: "a", title: "Chat a", open: true, cost: .5 }]); expect(h.chats[90][0]!.cost).toBeCloseTo(.6);
});

test("a reply that went on counts only what is new, and a deleted chat still counts", () => {
  const t = threads.get("a")! as any; t.turnList[0].usage = { input: 150, output: 60, cached: 9000, cost: .7 }; U.used(t, t.turnList[0]); expect(JSON.parse(file().at(-1)!)).toMatchObject({ i: "1", in: 50, out: 10, $: .2 });
  threads.delete("a"); const h = U.history(0, now); expect(sum(h, "chats").tokens).toBe(212); expect(h.chats[7]).toMatchObject([{ title: "Deleted chat", open: false }]);
  behind.count!("claude-code", "x", { input: 5, output: 5, cached: 0, cost: .01 }); behind.count!("codex", undefined, { input: 0, output: 0, cached: 0 }); expect(sum(U.history(0, now), "background")).toMatchObject({ tokens: 10, replies: 1 });
});

test("a cut-off line is skipped after a restart, and days follow the browser's clock", async () => {
  appendFileSync(join(configDir(), "usage-log.jsonl"), '{"i":"x","at'); const before = sum(U.history(0, now), "chats");
  process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = join(tmp, "other"); expect(U.history(0, now).days).toEqual([]); process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = tmp; expect(sum(U.history(0, now), "chats")).toEqual(before);
  const { dayOf } = await import("../shared/usagelog.ts"), at = Date.UTC(2027, 0, 1, 20); expect(dayOf(at, -330) - dayOf(at, 0)).toBe(1);
});
