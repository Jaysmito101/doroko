import { afterAll, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const tmp = mkdtempSync(join(process.cwd(), "dist", "outofusage-")), was = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
process.env.XDG_CONFIG_HOME = process.env.LOCALAPPDATA = tmp;
const quiet: any = { info() {}, warn() {}, error() {} };
const chat = await import("./agentchat.ts"), desks = await import("./desks.ts"), runner = await import("./channelrunner.ts"), lock = await import("./agentlock.ts"), { configDir } = await import("./paths.ts"), { saveConfig } = await import("./config.ts");
afterAll(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; rmSync(tmp, { recursive: true, force: true }); });
const git = (at: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const root = join(tmp, "repo"); mkdirSync(root); git(root, "init", "-q", "-b", "main"); writeFileSync(join(root, "a.txt"), "one\n"); git(root, "add", "."); git(root, "commit", "-qm", "one");
mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "w1", name: "maps", path: root }])); writeFileSync(join(configDir(), "policy.json"), JSON.stringify({ roots: [tmp], agents: { enabled: true, remoteMessages: true } }));
saveConfig({ deviceId: "abcdefgh12345678" });
const OUT = (inMs: number) => ({ id: "aaaaaaaaaa01", state: "error", startedAt: Date.now() - 5000, endedAt: Date.now(), rev: 1, prompt: "x", attachments: [], limitResetAt: Date.now() + inMs, blocks: [{ k: "text", text: "Half of it" }, { k: "error", text: "You've hit your 5-hour limit" }] }) as any;

test("an answer that runs out of usage goes back to the front of the queue and waits for the reset", () => {
  const shown = { id: "bbbbbbbbbb01", state: "error", endedAt: 5, blocks: [{ k: "error", text: "x" }] } as any, turn = OUT(3600_000), waiting = { id: "j2" } as any, d = { turnList: [turn], turns: 1, desk: { persona: "p", jobs: [waiting] } } as any;
  const job = { id: "j1", kind: "call", thread: "t", turn: shown.id, at: 1, prompt: "Fix it", said: "", next: ["q"] } as any;
  expect(desks.putBack(d, job, turn, { t: {} as any, turn: shown }, false)).toBe(true);
  expect(d.desk.jobs).toEqual([{ ...job, next: undefined, limits: 1 }, waiting].map((x) => JSON.parse(JSON.stringify(x)))); expect(d.turnList).toEqual([]);
  expect(shown).toMatchObject({ state: "running", endedAt: 0, blocks: [] }); expect(d.desk.limitUntil).toBeGreaterThan(Date.now() + 3590_000);
  for (const no of [{ ...job, kind: "compact" }, { ...job, invite: true }, { ...job, participation: "room" }, { ...job, limits: 12 }]) expect(desks.putBack(d, no, OUT(1000), undefined, false)).toBe(false);
  expect(desks.putBack(d, job, { ...OUT(1000), limitResetAt: undefined, blocks: [{ k: "error", text: "The agent exited with code 1." }] }, undefined, false)).toBe(false);
  // no time given: ever less often
  const none = () => ({ ...OUT(0), limitResetAt: undefined, blocks: [{ k: "error", text: "429 too many requests" }] }), now = Date.now();
  expect([0, 2, 9].map((limits) => { desks.putBack(d, { ...job, limits }, none(), undefined, false, now); return (d.desk.limitUntil - now) / 60_000; })).toEqual([15, 60, 120]);
});

const work = async (run: string, tree?: string) => {
  const sent: any[] = [], send = spyOn(chat, "send").mockImplementation(((_: any, a: any) => { lock.claim(a.workspaceJob.id, "chat", a.workspaceJob.lock ?? a.ws, "channel"); const id = "f".repeat(16); chat.kit.threads.set(id, { id, ws: "w1", title: "worker", rev: 0, running: true, turnList: [] } as any); sent.push(a); return { id }; }) as any);
  const end = async (turn: any) => { const a = sent.at(-1); await a.workspaceJob.finish({ id: "f".repeat(16) }, turn); (chat.kit.threads.get("f".repeat(16)) as any).running = false; lock.release(a.workspaceJob.id); };
  const ask = () => runner.onWorkspace(quiet, { do: "status", run }) as Promise<any>, until = async (f: () => unknown) => { for (let i = 0; i < 300 && !f(); i++) { await ask(); await Bun.sleep(20); } expect(f()).toBeTruthy(); };
  await runner.onWorkspace(quiet, { do: "start", run, ws: "w1", coding: { agent: "claude-code" }, text: "Write b.txt", by: { id: "p", name: "Tom" }, ...(tree ? { tree } : {}) } as any);
  return { sent, end, ask, until, send };
};
test("a worker that runs out of usage pauses, and goes on in the same chat with all it had done", async () => {
  for (const tree of [undefined, "c".repeat(16)]) {
    const w = await work((tree ? "1" : "2").repeat(16), tree), at = tree ? w.sent[0].workspaceJob.tree : root;
    try {
      writeFileSync(join(at, "b.txt"), "half\n"); await w.end(OUT(-58_000)); // the reset has just been: at least a second later
      const s = await w.ask(); expect(s).toMatchObject({ state: "waiting" }); expect(s.until).toBeGreaterThan(Date.now()); expect(s).not.toHaveProperty("paused"); expect(s.note).toContain("goes on by itself"); expect(w.sent).toHaveLength(1);
      await w.until(() => w.sent.length === 2); expect(w.sent[1]).toMatchObject({ thread: "f".repeat(16) }); expect(w.sent[1].prompt).toContain("Go on where you stopped"); expect(w.sent[1].interrupted).toContain("Write b.txt"); expect((await w.ask()).state).toBe("running");
      writeFileSync(join(at, "c.txt"), "rest\n"); await w.end({ state: "done", blocks: [{ k: "text", text: "All there." }] });
      expect(await w.ask()).toMatchObject({ state: "done", note: "All there.", files: ["b.txt", "c.txt"] }); // both halves are its revision
    } finally { w.send.mockRestore(); rmSync(join(root, "b.txt"), { force: true }); rmSync(join(root, "c.txt"), { force: true }); }
  }
}, 30_000);
test("one that waits for its usage can be stopped, and an ordinary failure is none", async () => {
  const w = await work("3".repeat(16)); try { await w.end(OUT(-58_000)); expect(await runner.onWorkspace(quiet, { do: "stop", run: "3".repeat(16) })).toMatchObject({ state: "stopped" }); await Bun.sleep(1300); await w.ask(); expect(w.sent).toHaveLength(1); } finally { w.send.mockRestore(); }
  const x = await work("4".repeat(16)); try { await x.end({ ...OUT(0), limitResetAt: undefined, blocks: [{ k: "error", text: "Crashed" }] }); expect(await x.ask()).toMatchObject({ state: "error" }); } finally { x.send.mockRestore(); }
}, 20_000);
