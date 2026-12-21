import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-cal-"));
const { db } = await import("./db.ts");
const cal = await import("./calendar.ts");
const { nextAfter, validateEventInput } = await import("../shared/calendar.ts");
const { initiateKeyExchange } = await import("../shared/pqc.ts");

const A = { userId: 951, username: "cal-a", csrf: "c", idHash: "h1" }, B = { userId: 952, username: "cal-b", csrf: "c", idHash: "h2" };
const T = "0123456789abcdef";
type Call = { dev: string; method: string; params: any };
let calls: Call[] = [], notices: any[] = [], online = new Set<string>();
let answer: (c: Call) => { ok: boolean; result?: unknown; error?: string };
const call = async (s: typeof A, method: string, path: string, body?: unknown) => {
  const r = (await cal.handleCalendar(new Request("http://localhost" + path, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), s, path, "203.0.113.9"))!;
  return { status: r.status, data: await r.json() as any };
};
const event = (o: Record<string, unknown> = {}) => ({ title: "Nightly", prompt: "check deps", at: Date.now() + 3600_000, target: { dev: "cal-d1", ws: "w1", agent: "codex" }, ...o });

beforeAll(() => {
  db.query("INSERT OR IGNORE INTO users (id, username, created_at) VALUES (951,'cal-a',0),(952,'cal-b',0)").run();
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

describe("encrypted channels between devices (the server only relays)", () => {
  const hs = initiateKeyExchange();
  const open = { to: "cal-d2", offer: hs.offer, sig: "a".repeat(128) };
  const env = { sid: "0123456789abcdef", seq: 1, iv: "AAAAAAAAAAAAAAAA", ct: "A".repeat(40) };
  const relayed = () => calls.filter((c) => c.method === "peer.open" || c.method === "peer.rpc");
  test("mesh roster includes only online siblings with keys", async () => {
    db.query("UPDATE devices SET idpk = ? WHERE id IN ('cal-d1','cal-d2','cal-x')").run("b".repeat(64));
    expect(await cal.deviceRequest("cal-d1", "peer.roster", {})).toEqual([{ id: "cal-d2", idpk: "b".repeat(64) }]);
    online.delete("cal-d2");
    expect(await cal.deviceRequest("cal-d1", "peer.roster", {})).toEqual([]);
  });
  test("peer.key tells a device another device's id, name and public key, within the account only", async () => {
    db.query("UPDATE devices SET idpk = ? WHERE id = 'cal-d2'").run("b".repeat(64));
    expect(await cal.deviceRequest("cal-d1", "peer.key", { name: "SERVER" })).toEqual({ id: "cal-d2", name: "server", idpk: "b".repeat(64) });
    expect(await cal.deviceRequest("cal-d2", "peer.key", { id: "cal-d1" })).toMatchObject({ id: "cal-d1", name: "laptop" });
    await expect(cal.deviceRequest("cal-d1", "peer.key", { name: "other" })).rejects.toThrow(/no such device/);   // another account's device
    await expect(cal.deviceRequest("cal-d1", "peer.key", { id: "cal-x" })).rejects.toThrow(/no such device/);
    await expect(cal.deviceRequest("cal-d1", "peer.key", {})).rejects.toThrow(/no such device/);
  });
  test("peer.open and peer.rpc forward opaque blobs to the target with the SERVER's word on who sent them, and keep a record that a channel was opened, never what is in it", async () => {
    answer = (c) => c.method === "peer.open" ? { ok: true, result: { answer: "opaque", sig: "s" } } : c.method === "peer.rpc" ? { ok: true, result: { sid: "x", env: "reply" } } : { ok: true, result: null };
    const before = (db.query("SELECT COUNT(*) AS n FROM audit WHERE event = 'peer_channel_opened'").get() as any).n;
    expect(await cal.deviceRequest("cal-d1", "peer.open", { ...open, from: "cal-x" })).toEqual({ answer: "opaque", sig: "s" }); // a claimed "from" is ignored
    expect(await cal.deviceRequest("cal-d1", "peer.rpc", { to: "cal-d2", env })).toEqual({ sid: "x", env: "reply" });
    const [o, r] = relayed();
    expect(o).toMatchObject({ dev: "cal-d2", method: "peer.open", params: { from: "cal-d1", offer: hs.offer, sig: "a".repeat(128) } });
    expect(r).toMatchObject({ dev: "cal-d2", method: "peer.rpc", params: { from: "cal-d1", env } });
    expect((db.query("SELECT COUNT(*) AS n FROM audit WHERE event = 'peer_channel_opened'").get() as any).n).toBe(before + 1);
    expect((db.query("SELECT detail FROM audit WHERE event = 'peer_channel_opened' ORDER BY id DESC LIMIT 1").get() as any).detail).toBe("laptop opened an encrypted channel to server");
  });
  test("only the owner's OTHER online devices, only well-formed blobs, and limits", async () => {
    answer = () => ({ ok: true, result: {} });
    await expect(cal.deviceRequest("cal-d1", "peer.open", { ...open, to: "cal-d1" })).rejects.toThrow(/no such device/);
    await expect(cal.deviceRequest("cal-d1", "peer.open", { ...open, to: "cal-x" })).rejects.toThrow(/no such device/);
    await expect(cal.deviceRequest("cal-d1", "peer.rpc", { to: "cal-x", env })).rejects.toThrow(/no such device/);
    await expect(cal.deviceRequest("cal-d1", "peer.open", { ...open, sig: "short" })).rejects.toThrow(/invalid channel request/);
    await expect(cal.deviceRequest("cal-d1", "peer.open", { ...open, offer: { mlkemPk: "x" } })).rejects.toThrow(/invalid channel request/);
    await expect(cal.deviceRequest("cal-d1", "peer.rpc", { to: "cal-d2", env: { ...env, ct: "!!" } })).rejects.toThrow(/invalid channel message/);
    await expect(cal.deviceRequest("cal-d1", "peer.rpc", { to: "cal-d2", env: { ...env, ct: "A".repeat(400_001) } })).rejects.toThrow(/invalid channel message/);
    expect(relayed().length).toBe(0);
    online.delete("cal-d2");
    await expect(cal.deviceRequest("cal-d1", "peer.open", open)).rejects.toThrow(/offline/);
    await expect(cal.deviceRequest("cal-d1", "peer.rpc", { to: "cal-d2", env })).rejects.toThrow(/offline/);
    online.add("cal-d2");
    answer = () => ({ ok: false, error: "invalid request" });
    await expect(cal.deviceRequest("cal-d1", "peer.open", open)).rejects.toThrow(/older Doroko/);
    answer = () => ({ ok: true, result: {} });
    let ok = 0, limited = 0;
    for (let n = 0; n < 125; n++) { try { await cal.deviceRequest("cal-d2", "peer.open", { ...open, to: "cal-d1" }); ok++; } catch (e) { if (/at most 120/.test((e as Error).message)) limited++; } }
    expect(ok).toBe(120); expect(limited).toBe(5);
  });
  test("the old plaintext requests are gone: the server cannot carry a command or a message", async () => {
    for (const m of ["shell.remote", "agent.send"]) await expect(cal.deviceRequest("cal-d1", m, { device: "server", command: "ls", message: "hi" })).rejects.toThrow(/unknown request/);
  });
});

describe("tasks: they live on the devices now", () => {
  test("repeat times, and what is refused", () => {
    expect(nextAfter(1000, undefined, 2000)).toBeNull();
    expect(nextAfter(0, 5, 300_000)).toBe(600_000);
    expect(validateEventInput(event({ every: 2 }))).toBeNull();
    expect(validateEventInput(event({ target: { dev: "d", ws: "w", agent: "bash" } }))).toBeNull();
  });
  test("the server no longer stores, runs or moves tasks; devices asking for it are told to update", async () => {
    expect((await call(A, "POST", "/api/calendar", event())).status).toBe(410);
    expect((await call(A, "GET", "/api/queue")).status).toBe(410);
    expect((await call(A, "POST", "/api/handover", {})).status).toBe(410);
    await expect(cal.deviceRequest("cal-d1", "calendar.create", event())).rejects.toThrow(/live on each device/);
    expect(calls).toEqual([]); // nothing was sent to any device
  });
  test("tasks stored before can be read once by their owner, to move them to their devices, then removed", async () => {
    db.query("INSERT INTO calendar_events (id, user_id, title, prompt, target, at, every, next_at, context_meta, context_text, created_at, updated_at) VALUES ('0123456789abcde1', 951, 'Nightly', 'check deps', ?, 5, 60, 10, ?, 'the transcript', 1, 1)")
      .run(JSON.stringify({ dev: "cal-d1", ws: "w1", agent: "codex" }), JSON.stringify({ dev: "cal-d1", thread: T, title: "Auth", chars: 14 }));
    expect((await call(B, "GET", "/api/calendar/legacy")).data).toEqual([]);
    const got = (await call(A, "GET", "/api/calendar/legacy")).data;
    expect(got).toEqual([{ id: "0123456789abcde1", title: "Nightly", notes: "", prompt: "check deps", target: { dev: "cal-d1", ws: "w1", agent: "codex" }, at: 5, every: 60, nextAt: 10, enabled: true, context: { dev: "cal-d1", thread: T, title: "Auth", text: "the transcript" } }]);
    expect((await call(A, "POST", "/api/calendar/legacy/clear", { ids: ["0000000000000000"] })).data).toEqual({ ok: true, removed: 0 }); // only those named
    expect((await call(B, "POST", "/api/calendar/legacy/clear", { ids: ["0123456789abcde1"] })).data).toEqual({ ok: true, removed: 0 });
    expect((await call(A, "POST", "/api/calendar/legacy/clear", { ids: ["0123456789abcde1"] })).data).toEqual({ ok: true, removed: 1 });
    expect((await call(A, "GET", "/api/calendar/legacy")).data).toEqual([]);
  });
});

describe("agents discovering devices", () => {
  test("lists the owner's own devices (names, who is online), never their workspaces or another account's", async () => {
    online.delete("cal-d2");
    const list = await cal.deviceRequest("cal-d1", "devices.remote", {}) as any[];
    expect(list.map((d) => d.name)).toEqual(["laptop", "server"]);
    expect(list[0]).toMatchObject({ self: true, online: true });
    expect(list[1]).toMatchObject({ self: false, online: false });
    expect(calls).toEqual([]); // workspaces come from each device over the encrypted channel, not through the server
  });
  test("the old relays that let the server read files, notes and conversations are gone", async () => {
    for (const m of ["remote.fs", "remote.p2p", "notes.remote", "conversations.remote"]) await expect(cal.deviceRequest("cal-d1", m, { device: "server" })).rejects.toThrow(/unknown request/);
  });
});
