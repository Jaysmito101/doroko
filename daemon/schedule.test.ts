import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-sched-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; } try { rmSync(tmp, { recursive: true, force: true }); } catch {} });

// the agent runner, stood in for: what the queue asks of it and what it answers
let sends: any[] = [], answer: (a: any) => any = () => ({ id: "aaaaaaaaaaaaaaaa", turn: "t1" }), ended: (job: string, state: "done" | "error" | "stopped", thread: string) => void = () => {};
mock.module("./agentchat.ts", () => ({
  send: (_l: unknown, a: any) => { sends.push(a); return answer(a); },
  stop: () => {}, onJobEnded: (f: typeof ended) => { ended = f; }, transcript: () => ({ title: "t", text: "x" }), list: () => [],
}));
mock.module("./uplink.ts", () => ({ sendNotice: () => {}, request: async () => { throw new Error("no server"); }, sendJob: () => {} }));
const { configDir } = await import("./paths.ts");
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "config.json"), JSON.stringify({ server: "http://localhost:1", deviceId: "devS", secret: "x".repeat(40) }));
const schedule = await import("./schedule.ts");
schedule.start({ info() {}, warn() {}, error() {} } as any);
afterAll(() => schedule.stop());

const target = { ws: "w1", agent: "codex" as const };
beforeEach(() => { sends = []; answer = () => ({ id: "aaaaaaaaaaaaaaaa", turn: "t1" }); for (const e of schedule.list().events) schedule.deleteEvent(e.id); });

test("tasks live here: a due one-off starts once in this device's queue, and the queue learns when its reply ended", async () => {
  const ev = schedule.saveEvent({ title: "", notes: "", prompt: "check deps", target, at: Date.now() - 1000, enabled: true });
  expect(ev.target.dev).toBe("devS"); // always this device
  await schedule.tick();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ ws: "w1", agent: "codex", prompt: "check deps", origin: "queue" });
  const job = schedule.list().jobs.find((j) => j.eventId === ev.id)!;
  expect(job.state).toBe("running");
  ended(job.id, "done", "aaaaaaaaaaaaaaaa");
  expect(schedule.list().jobs.find((j) => j.id === job.id)!.state).toBe("done");
  await schedule.tick();
  expect(sends).toHaveLength(1); // a one-off runs once
  expect(schedule.list().events.find((e) => e.id === ev.id)!.enabled).toBe(false);
});

test("a busy agent makes a job wait without using an attempt; a real failure is retried, then fails", async () => {
  answer = () => { throw new Error("this thread is still answering"); };
  schedule.enqueue({ kind: "task", title: "busy", prompt: "p", target });
  await schedule.tick();
  let j = schedule.list().jobs.find((x) => x.title === "busy")!;
  expect(j).toMatchObject({ state: "waiting", attempts: 0 });
  answer = () => { throw new Error("agent not installed"); };
  schedule.jobAction(j.id, "top"); // due now
  await schedule.tick();
  j = schedule.list().jobs.find((x) => x.id === j.id)!;
  expect(j).toMatchObject({ state: "waiting", attempts: 1 });
  expect(j.nextTryAt).toBeGreaterThan(Date.now() + 20_000); // a pause before the next try
});

test("a conversation that is gone starts a fresh one; cancel and retry work on this device's own jobs", async () => {
  answer = (a) => { if (a.thread) throw new Error("unknown thread"); return { id: "bbbbbbbbbbbbbbbb", turn: "t2" }; };
  const j = schedule.enqueue({ kind: "handover", title: "brief", prompt: "continue", target: { ...target, thread: "0123456789abcdef" }, priority: 10 });
  await schedule.tick();
  expect(sends.map((s) => s.thread)).toEqual(["0123456789abcdef", undefined]);
  expect(sends[1]).toMatchObject({ origin: "handover" });
  expect(schedule.jobAction(j.id, "cancel").state).toBe("cancelled");
  expect(schedule.jobAction(j.id, "retry").state).toBe("queued");
  expect(() => schedule.jobAction("ffffffffffffffff", "cancel")).toThrow(/no such job/);
});

test("a repeating task moves on and does not pile up while its last run still waits", async () => {
  answer = () => { throw new Error("too many agent runs in progress"); };
  const ev = schedule.saveEvent({ title: "loop", notes: "", prompt: "p", target, at: Date.now() - 60 * 60_000, every: 5, enabled: true });
  await schedule.tick();
  const e = schedule.list().events.find((x) => x.id === ev.id)!;
  expect(e.nextAt!).toBeGreaterThan(Date.now());
  expect(schedule.list().jobs.filter((j) => j.eventId === ev.id && j.state === "waiting")).toHaveLength(1);
});
