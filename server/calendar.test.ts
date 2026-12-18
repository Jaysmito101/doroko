import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-cal-"));
const { db } = await import("./db.ts");
const cal = await import("./calendar.ts");
const { nextAfter, validateEventInput, validateHandover, CAL_LIMITS } = await import("../shared/calendar.ts");

const A = { userId: 951, username: "cal-a", csrf: "c", idHash: "h1" }, B = { userId: 952, username: "cal-b", csrf: "c", idHash: "h2" };
const T = "0123456789abcdef";
type Call = { dev: string; method: string; params: any };
let calls: Call[] = [], notices: any[] = [], online = new Set<string>();
let answer: (c: Call) => { ok: boolean; result?: unknown; error?: string };
const sent = () => calls.filter((c) => c.method === "chat.send");
const settle = async () => { await cal.tick(); await Bun.sleep(5); };
const call = async (s: typeof A, method: string, path: string, body?: unknown) => {
  const r = (await cal.handleCalendar(new Request("http://localhost" + path, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), s, path, "203.0.113.9"))!;
  return { status: r.status, data: await r.json() as any };
};
const event = (o: Record<string, unknown> = {}) => ({ title: "Nightly", prompt: "check deps", at: Date.now() + 3600_000, target: { dev: "cal-d1", ws: "w1", agent: "codex" }, ...o });
const jobs = async (s = A) => (await call(s, "GET", "/api/calendar")).data.jobs as any[];

beforeAll(() => {
  db.query("INSERT OR IGNORE INTO users (id, username, pw_hash, created_at) VALUES (951,'cal-a','x',0),(952,'cal-b','x',0)").run();
  db.query("INSERT OR IGNORE INTO devices (id, owner_id, name, os, arch, secret_hash, created_at, protocol) VALUES ('cal-d1',951,'laptop','linux','x64','h',0,19),('cal-d2',951,'server','linux','x64','h',0,19),('cal-x',952,'other','linux','x64','h',0,19)").run();
});
beforeEach(() => {
  db.run("DELETE FROM calendar_events"); db.run("DELETE FROM calendar_jobs");
  calls = []; notices = []; online = new Set(["cal-d1", "cal-d2", "cal-x"]);
  answer = (c) => (c.method === "chat.send" ? { ok: true, result: { id: T, turn: "aaaaaaaaaaaa" } } : { ok: true, result: null });
  cal.stopCalendar();
  cal.initCalendar({ call: async (dev, method, params) => { const c = { dev, method, params }; calls.push(c); return answer(c); }, online: (d) => online.has(d), changed() {}, notice: (_d, n) => notices.push(n) }, 1e9);
});
afterAll(() => cal.stopCalendar());

describe("calendar events", () => {
  test("repeat times, and what is refused", () => {
    expect(nextAfter(1000, undefined, 2000)).toBeNull();
    expect(nextAfter(0, 5, 300_000)).toBe(600_000); // strictly after now, on the original grid
    expect(validateEventInput(event({ every: 2 }))).toBeNull();
    expect(validateEventInput(event({ prompt: " " }))).toBeNull();
    expect(validateEventInput(event({ target: { dev: "../x", ws: "w", agent: "codex" } }))).toBeNull();
    expect(validateEventInput(event({ target: { dev: "d", ws: "w", agent: "bash" } }))).toBeNull();
    expect(validateHandover({ from: { dev: "a", thread: "zz" }, to: { dev: "b", ws: "w", agent: "codex" } })).toBeNull();
  });
  test("belong to their account: nobody else can see, change, run or aim one at your device", async () => {
    const e = (await call(A, "POST", "/api/calendar", event())).data;
    expect((await call(B, "GET", "/api/calendar")).data.events).toEqual([]);
    for (const [m, p, b] of [["PATCH", "", event()], ["DELETE", "", undefined], ["POST", "/run", {}]] as const) expect((await call(B, m, `/api/calendar/${e.id}${p}`, b)).status).toBe(404);
    expect((await call(B, "POST", "/api/calendar", event())).status).toBe(404); // A's device
    expect((await call(A, "POST", "/api/calendar", event({ context: { dev: "cal-x", thread: T } }))).status).toBe(404); // B's conversation
    const j = (await call(A, "POST", `/api/calendar/${e.id}/run`)).data;
    expect((await call(B, "POST", `/api/queue/${j.id}/cancel`)).status).toBe(404);
  });
  test("a due one-off runs once; a repeating one runs and moves on; a paused one does not", async () => {
    await call(A, "POST", "/api/calendar", event({ title: "once", at: Date.now() - 1000 }));
    await call(A, "POST", "/api/calendar", event({ title: "off", at: Date.now() - 1000, enabled: false }));
    await settle(); await settle();
    expect(sent().map((c) => c.params.prompt)).toEqual(["check deps"]);
    expect((await call(A, "GET", "/api/calendar")).data.events.find((e: any) => e.title === "once")).toMatchObject({ runs: 1, nextAt: null });
    const r = (await call(A, "POST", "/api/calendar", event({ title: "rep", every: 60 }))).data;
    db.query("UPDATE calendar_events SET next_at = ? WHERE id = ?").run(Date.now() - 5, r.id);
    await settle();
    expect((await call(A, "GET", "/api/calendar")).data.events.find((e: any) => e.title === "rep").nextAt).toBeGreaterThan(Date.now());
  });
  test("shared context: the transcript is taken now, sent with the task, and never listed", async () => {
    answer = (c) => (c.method === "chat.transcript" ? { ok: true, result: { title: "Auth work", text: "# Auth\x1b work\nsecret plan" } } : { ok: true, result: { id: T, turn: "a" } });
    const e = (await call(A, "POST", "/api/calendar", event({ at: Date.now() - 1, context: { dev: "cal-d2", thread: T } }))).data;
    expect(e.context).toMatchObject({ title: "Auth work", dev: "cal-d2" });
    await settle();
    expect(sent()[0]!.params).toMatchObject({ context: "# Auth work\nsecret plan", contextTitle: "Auth work" });
    expect(JSON.stringify((await call(A, "GET", "/api/calendar")).data)).not.toContain("secret plan");
    online.delete("cal-d2");
    expect((await call(A, "POST", "/api/calendar", event({ context: { dev: "cal-d2", thread: T } }))).status).toBe(409);
  });
});

describe("agent queues", () => {
  const now = async (title: string, o: Record<string, unknown> = {}) => (await call(A, "POST", "/api/calendar", event({ title, prompt: title, at: Date.now() - 1, ...o }))).data;
  test("one job at a time per device, in order; the next goes when the device reports the end", async () => {
    await now("one"); await settle(); await now("two"); await now("elsewhere", { target: { dev: "cal-d2", ws: "w", agent: "codex" } }); await settle();
    expect(sent().map((c) => c.params.prompt)).toEqual(["one", "elsewhere"]);
    const one = (await jobs()).find((j) => j.title === "one");
    cal.jobReport("cal-d2", { t: "job", job: one.id, state: "done", thread: T }); // not its device: ignored
    expect((await jobs()).find((j) => j.title === "one").state).toBe("running");
    cal.jobReport("cal-d1", { t: "job", job: one.id, state: "done", thread: T }); await settle();
    expect((await jobs()).find((j) => j.title === "one").state).toBe("done");
    expect(sent().at(-1)!.params.prompt).toBe("two");
  });
  test("a busy agent or an offline device makes a job wait without using up its attempts, and keeps the order", async () => {
    answer = () => ({ ok: false, error: "agent is busy in chat mode" });
    await now("first"); await settle(); await now("second"); await settle();
    expect(sent().length).toBe(1); // the whole queue holds while the agent is busy
    expect((await jobs()).find((j) => j.title === "first")).toMatchObject({ state: "waiting", attempts: 0, lastError: "agent busy" });
    online.delete("cal-d1"); answer = () => ({ ok: true, result: { id: T, turn: "a" } });
    cal.deviceOnline("cal-d1"); await settle();
    expect(sent().length).toBe(1);
    online.add("cal-d1"); cal.deviceOnline("cal-d1"); await settle();
    expect(sent().at(-1)!.params.prompt).toBe("first");
  });
  test("a failed delivery is retried with growing pauses, then fails and tells the person", async () => {
    answer = () => ({ ok: false, error: "agent not installed" });
    await now("bad"); await settle();
    const j = (await jobs())[0];
    expect(j.attempts).toBe(1); expect(j.nextTryAt).toBeGreaterThan(Date.now() + 20_000);
    for (let i = 0; i < CAL_LIMITS.maxAttempts; i++) { db.run("UPDATE calendar_jobs SET next_try_at = 0 WHERE state = 'waiting'"); await settle(); }
    expect((await jobs())[0]).toMatchObject({ state: "failed", attempts: CAL_LIMITS.maxAttempts, lastError: "agent not installed" });
    expect(notices).toHaveLength(1);
    answer = () => ({ ok: true, result: { id: T, turn: "a" } });
    expect((await call(A, "POST", `/api/queue/${j.id}/retry`)).status).toBe(200); await settle();
    expect((await jobs())[0].state).toBe("running");
  });
  test("a conversation that is gone falls back to a fresh one", async () => {
    answer = (c) => (c.params.thread ? { ok: false, error: "unknown thread" } : { ok: true, result: { id: "fedcba9876543210", turn: "a" } });
    await now("cont", { target: { dev: "cal-d1", ws: "w1", agent: "codex", thread: T } }); await settle(); await settle();
    expect(sent().map((c) => c.params.thread)).toEqual([T, undefined]);
    expect((await jobs())[0]).toMatchObject({ state: "running", thread: "fedcba9876543210" });
  });
  test("a server restart during a delivery tries it again with the same job id", async () => {
    await now("x"); await settle(); const id = (await jobs())[0].id;
    db.query("UPDATE calendar_jobs SET state = 'delivering'").run();
    cal.initCalendar({ call: async (dev, method, params) => { calls.push({ dev, method, params }); return { ok: true, result: { id: T, turn: "a" } }; }, online: () => true, changed() {}, notice() {} }, 1e9);
    await settle();
    expect(sent().map((c) => c.params.job)).toEqual([id, id]);
  });
  test("cancel and move to the front", async () => {
    answer = () => ({ ok: false, error: "agent is busy in chat mode" });
    await now("a1"); await settle(); await now("b1"); await settle();
    const [b, a] = [(await jobs()).find((j) => j.title === "b1"), (await jobs()).find((j) => j.title === "a1")];
    answer = () => ({ ok: true, result: { id: T, turn: "a" } });
    expect((await call(A, "POST", `/api/queue/${b.id}/top`)).status).toBe(200); await settle();
    expect(sent().at(-1)!.params.prompt).toBe("b1");
    expect((await call(A, "POST", `/api/queue/${a.id}/cancel`)).data.state).toBe("cancelled");
    expect((await call(A, "POST", `/api/queue/${b.id}/cancel`)).status).toBe(409); // already running
    const lanes = (await call(A, "GET", "/api/queue")).data;
    expect(lanes).toHaveLength(1); expect(lanes[0]).toMatchObject({ device: "laptop", agent: "codex", online: true });
  });
});

describe("devices using the calendar for their agents", () => {
  test("can only target themselves, and only see and cancel their own tasks", async () => {
    const other = (await call(A, "POST", "/api/calendar", event({ target: { dev: "cal-d2", ws: "w", agent: "codex" } }))).data;
    const e: any = await cal.deviceRequest("cal-d1", "calendar.create", { prompt: "later", at: Date.now() + 1e6, target: { dev: "cal-d2", ws: "w1", agent: "codex" } });
    expect(e).toMatchObject({ createdBy: "agent", target: { dev: "cal-d1" } });
    expect((await cal.deviceRequest("cal-d1", "calendar.list", {}) as any[]).map((x) => x.id)).toEqual([e.id]);
    await expect(cal.deviceRequest("cal-d1", "calendar.cancel", { id: other.id })).rejects.toThrow(/unknown task/);
    await expect(cal.deviceRequest("cal-d1", "users.list", {})).rejects.toThrow(/unknown request/);
    await expect(cal.deviceRequest("cal-d1", "calendar.create", { prompt: "x" })).rejects.toThrow(/invalid/);
    await cal.deviceRequest("cal-d1", "calendar.cancel", { id: e.id });
  });
});

describe("agents messaging agents on another device", () => {
  const remoteAnswer = (c: Call) => c.method === "ws.list" ? { ok: true, result: [{ id: "w1", name: "backend" }] }
    : c.method === "chat.threads" ? { ok: true, result: [{ id: T, title: "Auth work", agent: "codex", ws: "w1", turns: 2 }, { id: "1".repeat(16), title: "Gone", agent: "codex", ws: "w1", turns: 1, handedOver: { dev: "x" } }] }
    : c.method === "chat.send" ? { ok: true, result: { id: T, turn: "aaaaaaaaaaaa" } } : { ok: true, result: null };
  test("a dry run describes the target and queues nothing; a real one queues a job for THAT device with the sender named by the server", async () => {
    answer = remoteAnswer;
    const dry: any = await cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "check the migration", thread: T, dry: true });
    expect(dry).toEqual({ device: "server", workspace: "backend", agent: "codex", thread: T, title: "Auth work" });
    expect((await jobs()).length).toBe(0);
    const r: any = await cal.deviceRequest("cal-d1", "agent.send", { device: "SERVER", message: "check the migration", thread: T });
    expect(r).toMatchObject({ queued: true, device: "server", thread: T });
    const [job] = await jobs();
    expect(job).toMatchObject({ kind: "task", target: { dev: "cal-d2", ws: "w1", agent: "codex", thread: T } });
    expect(job.prompt).toMatch(/^\[Sent by an agent on "laptop" and approved by the person there\./);
    expect(job.prompt).toContain("check the migration");
    await settle();
    expect(sent()[0]).toMatchObject({ dev: "cal-d2" });
  });
  test("a new conversation needs a real workspace and a real agent; the target's workspace and agent come from the device, not the sender, for an existing one", async () => {
    answer = remoteAnswer;
    expect(await cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "hi", ws: "w1", agent: "claude-code", dry: true })).toMatchObject({ workspace: "backend", agent: "claude-code", thread: null });
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "hi", ws: "nope", agent: "codex" })).rejects.toThrow(/no workspace/);
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "hi", ws: "w1", agent: "bash" })).rejects.toThrow(/agent/);
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "hi", thread: "2".repeat(16) })).rejects.toThrow(/no such conversation/);
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "hi", thread: "1".repeat(16) })).rejects.toThrow(/handed over/);
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "hi", thread: "zz" })).rejects.toThrow(/invalid conversation/);
    expect((await jobs()).length).toBe(0);
  });
  test("only the owner's OTHER online devices; nothing empty or oversized; and a limit per hour", async () => {
    answer = remoteAnswer;
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "laptop", message: "hi", thread: T })).rejects.toThrow(/this device/);
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "other", message: "hi", thread: T })).rejects.toThrow(/no device named/); // another account's device
    online.delete("cal-d2");
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "hi", thread: T })).rejects.toThrow(/offline/);
    online.add("cal-d2");
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "  ", thread: T })).rejects.toThrow(/invalid message/);
    await expect(cal.deviceRequest("cal-d1", "agent.send", { device: "server", message: "x".repeat(CAL_LIMITS.prompt), thread: T })).rejects.toThrow(/invalid message/);
    let ok = 0, limited = 0;
    for (let n = 0; n < 24; n++) { try { await cal.deviceRequest("cal-d2", "agent.send", { device: "laptop", message: "ping", ws: "w1", agent: "codex" }); ok++; } catch (e) { if (/at most 20/.test((e as Error).message)) limited++; } }
    expect(ok).toBeLessThanOrEqual(20);
    expect(limited).toBeGreaterThan(0);
  });
});

describe("agents reading other conversations", () => {
  test("only on the owner's other online devices, listed or read as a transcript, and nothing else", async () => {
    answer = (c) => c.method === "chat.threads" ? { ok: true, result: [{ id: T, title: "Auth", agent: "codex", ws: "w1", turns: 2, updatedAt: 5, extra: "x" }, { id: "0".repeat(16), title: "Empty", agent: "codex", ws: "w1", turns: 0, updatedAt: 6 }] }
      : c.method === "chat.transcript" ? { ok: true, result: { title: "Auth", text: "# Auth\x1b\nplan" } } : { ok: true, result: null };
    expect(await cal.deviceRequest("cal-d1", "conversations.remote", { device: "server", op: "list" })).toEqual([{ id: T, title: "Auth", agent: "codex", ws: "w1", turns: 2, updatedAt: 5 }]);
    expect(await cal.deviceRequest("cal-d1", "conversations.remote", { device: "SERVER", op: "read", thread: T, max: 2000 })).toEqual({ text: "# Auth\nplan" });
    await expect(cal.deviceRequest("cal-d1", "conversations.remote", { device: "other", op: "list" })).rejects.toThrow(/no device named/); // another account's
    await expect(cal.deviceRequest("cal-d1", "conversations.remote", { device: "laptop", op: "list" })).rejects.toThrow(/this device/);
    await expect(cal.deviceRequest("cal-d1", "conversations.remote", { device: "server", op: "read", thread: "../x", max: 2000 })).rejects.toThrow(/invalid/);
    online.delete("cal-d2");
    await expect(cal.deviceRequest("cal-d1", "conversations.remote", { device: "server", op: "list" })).rejects.toThrow(/offline/);
  });
});

describe("handover", () => {
  const bundle = "QUJD".repeat(25_000); // 100,000 characters: several pieces
  const device = (c: Call) => c.method === "chat.thread" ? { ok: true, result: { thread: { running: false } } }
    : c.method === "chat.export" ? { ok: true, result: { title: "Auth", agent: "claude-code", device: "laptop", workspace: "app", turns: 3, bundle } }
    : c.method === "chat.import" ? { ok: true, result: { id: "fedcba9876543210", title: "Auth" } }
    : c.method === "chat.send" ? { ok: true, result: { id: "fedcba9876543210", turn: "a" } } : { ok: true, result: {} };
  const body = { from: { dev: "cal-d1", thread: T }, to: { dev: "cal-d2", ws: "w2", agent: "codex" }, note: "finish the tests" };
  test("moves the whole history, marks the source, takes planned work along and briefs the new agent", async () => {
    answer = device;
    const planned = (await call(A, "POST", "/api/calendar", event({ target: { dev: "cal-d1", ws: "w1", agent: "claude-code", thread: T } }))).data;
    const r = await call(A, "POST", "/api/handover", body);
    expect(r.data).toMatchObject({ thread: "fedcba9876543210", dev: "cal-d2", ws: "w2", sourceMarked: true });
    const pieces = calls.filter((c) => c.method === "chat.import.chunk");
    expect(pieces.length).toBe(3); expect(pieces.map((c) => c.params.data).join("")).toBe(bundle);
    expect(calls.find((c) => c.method === "chat.import")!.params.from).toMatchObject({ agent: "Claude Code", workspace: "app" });
    expect(calls.find((c) => c.method === "chat.handedover")!.params).toMatchObject({ thread: T, remove: false, to: { dev: "cal-d2", thread: "fedcba9876543210" } });
    await settle();
    expect(sent().at(-1)!).toMatchObject({ dev: "cal-d2", params: { origin: "handover", thread: "fedcba9876543210", prompt: "finish the tests" } });
    expect((await call(A, "GET", "/api/calendar")).data.events.find((e: any) => e.id === planned.id).target).toEqual({ dev: "cal-d2", ws: "w2", agent: "codex", thread: "fedcba9876543210" });
  });
  test("nothing is marked when the target refuses; other accounts and offline devices are refused first", async () => {
    answer = (c) => (c.method === "chat.import" ? { ok: false, error: "unknown workspace" } : device(c));
    expect((await call(A, "POST", "/api/handover", body)).status).toBe(422);
    expect(calls.some((c) => c.method === "chat.handedover")).toBe(false);
    calls = [];
    expect((await call(B, "POST", "/api/handover", body)).status).toBe(404);
    online.delete("cal-d2");
    expect((await call(A, "POST", "/api/handover", body)).status).toBe(409);
    expect(calls).toEqual([]); // nothing was stopped
  });
});

describe("agents discovering devices", () => {
  test("lists the owner's own devices with workspaces of the online ones, never another account's", async () => {
    answer = (c) => c.method === "ws.list" ? { ok: true, result: [{ id: "w1", name: "app", path: "C:/secret/path" }] } : { ok: true, result: null };
    online.delete("cal-d2");
    const list = await cal.deviceRequest("cal-d1", "devices.remote", {}) as any[];
    expect(list.map((d) => d.name)).toEqual(["laptop", "server"]);
    expect(list[0]).toMatchObject({ self: true, online: true, workspaces: [{ id: "w1", name: "app" }] });
    expect(list[1]).toMatchObject({ self: false, online: false });
    expect(list[1].workspaces).toBeUndefined();
    expect(JSON.stringify(list)).not.toContain("secret");
  });

  test("relays remote.fs and rejects invalid remote.p2p or cross-account targets", async () => {
    online.add("cal-d2");
    calls = [];
    answer = (c) => c.method === "remote.fs" ? { ok: true, result: { path: "", entries: [{ name: "a.ts", type: "file", size: 12 }], total: 1 } } : { ok: true, result: null };
    const r = await cal.deviceRequest("cal-d1", "remote.fs", { device: "server", op: "tree", ws: "w1", path: "" }) as any;
    expect(r.entries[0].name).toBe("a.ts");
    expect(calls[0]).toMatchObject({ dev: "cal-d2", method: "remote.fs", params: { op: "tree", ws: "w1", path: "" } });
    await expect(cal.deviceRequest("cal-d1", "remote.fs", { device: "server", op: "tree", ws: "w1", path: "../secret" })).rejects.toThrow(/invalid remote file/);
    await expect(cal.deviceRequest("cal-d1", "remote.p2p", { device: "server", sdp: "bad" })).rejects.toThrow(/invalid WebRTC P2P offer/);
  });
});
