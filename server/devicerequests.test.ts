import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-cal-"));
const { db } = await import("./db.ts");
const { deviceRequest, initDeviceRequests } = await import("./devicerequests.ts");
const { initiateKeyExchange } = await import("../shared/pqc.ts");

type Call = { dev: string; method: string; params: any };
let calls: Call[] = [], online = new Set<string>();
let answer: (c: Call) => { ok: boolean; result?: unknown; error?: string };
beforeAll(() => {
  db.query("INSERT OR IGNORE INTO account_keys (user_id, root_pk, wrapped, created_at) VALUES (951,'cal-a','{}',0),(952,'cal-b','{}',0)").run();
  db.query("INSERT OR IGNORE INTO devices (id, owner_id, name, os, arch, secret_hash, created_at, protocol) VALUES ('cal-d1',951,'laptop','linux','x64','h',0,19),('cal-d2',951,'server','linux','x64','h',0,19),('cal-x',952,'other','linux','x64','h',0,19)").run();
});
beforeEach(() => {
  calls = []; online = new Set(["cal-d1", "cal-d2", "cal-x"]);
  answer = () => ({ ok: true, result: null });
  initDeviceRequests({ call: async (dev, method, params) => { const c = { dev, method, params }; calls.push(c); return answer(c); }, online: (d) => online.has(d) });
});
afterAll(() => initDeviceRequests(null));

describe("encrypted channels between devices (the server only relays)", () => {
  const hs = initiateKeyExchange();
  const open = { to: "cal-d2", offer: hs.offer, sig: "a".repeat(128) };
  const env = { sid: "0123456789abcdef", seq: 1, iv: "AAAAAAAAAAAAAAAA", ct: "A".repeat(40) };
  const relayed = () => calls.filter((c) => c.method === "peer.open" || c.method === "peer.rpc");
  test("mesh roster includes only online siblings with keys", async () => {
    db.query("UPDATE devices SET idpk = ? WHERE id IN ('cal-d1','cal-d2','cal-x')").run("b".repeat(64));
    expect(await deviceRequest("cal-d1", "peer.roster", {})).toEqual([{ id: "cal-d2", idpk: "b".repeat(64), name: expect.any(String) }]);
    online.delete("cal-d2");
    expect(await deviceRequest("cal-d1", "peer.roster", {})).toEqual([]);
  });
  test("peer.key tells a device another device's id, name and public key, within the account only", async () => {
    db.query("UPDATE devices SET idpk = ? WHERE id = 'cal-d2'").run("b".repeat(64));
    expect(await deviceRequest("cal-d1", "peer.key", { name: "SERVER" })).toEqual({ id: "cal-d2", name: "server", idpk: "b".repeat(64) });
    expect(await deviceRequest("cal-d2", "peer.key", { id: "cal-d1" })).toMatchObject({ id: "cal-d1", name: "laptop" });
    await expect(deviceRequest("cal-d1", "peer.key", { name: "other" })).rejects.toThrow(/no such device/);   // another account's device
    await expect(deviceRequest("cal-d1", "peer.key", { id: "cal-x" })).rejects.toThrow(/no such device/);
    await expect(deviceRequest("cal-d1", "peer.key", {})).rejects.toThrow(/no such device/);
  });
  test("peer.open and peer.rpc forward opaque blobs to the target with the SERVER's word on who sent them, and keep a record that a channel was opened, never what is in it", async () => {
    answer = (c) => c.method === "peer.open" ? { ok: true, result: { answer: "opaque", sig: "s" } } : c.method === "peer.rpc" ? { ok: true, result: { sid: "x", env: "reply" } } : { ok: true, result: null };
    const before = (db.query("SELECT COUNT(*) AS n FROM audit WHERE event = 'peer_channel_opened'").get() as any).n;
    expect(await deviceRequest("cal-d1", "peer.open", { ...open, from: "cal-x" })).toEqual({ answer: "opaque", sig: "s" }); // a claimed "from" is ignored
    expect(await deviceRequest("cal-d1", "peer.rpc", { to: "cal-d2", env })).toEqual({ sid: "x", env: "reply" });
    const [o, r] = relayed();
    expect(o).toMatchObject({ dev: "cal-d2", method: "peer.open", params: { from: "cal-d1", offer: hs.offer, sig: "a".repeat(128) } });
    expect(r).toMatchObject({ dev: "cal-d2", method: "peer.rpc", params: { from: "cal-d1", env } });
    expect((db.query("SELECT COUNT(*) AS n FROM audit WHERE event = 'peer_channel_opened'").get() as any).n).toBe(before + 1);
    expect((db.query("SELECT detail FROM audit WHERE event = 'peer_channel_opened' ORDER BY id DESC LIMIT 1").get() as any).detail).toBe("laptop opened an encrypted channel to server");
  });
  test("only the owner's OTHER online devices, only well-formed blobs, and limits", async () => {
    answer = () => ({ ok: true, result: {} });
    await expect(deviceRequest("cal-d1", "peer.open", { ...open, to: "cal-d1" })).rejects.toThrow(/no such device/);
    await expect(deviceRequest("cal-d1", "peer.open", { ...open, to: "cal-x" })).rejects.toThrow(/no such device/);
    await expect(deviceRequest("cal-d1", "peer.rpc", { to: "cal-x", env })).rejects.toThrow(/no such device/);
    await expect(deviceRequest("cal-d1", "peer.open", { ...open, sig: "short" })).rejects.toThrow(/invalid channel request/);
    await expect(deviceRequest("cal-d1", "peer.open", { ...open, offer: { mlkemPk: "x" } })).rejects.toThrow(/invalid channel request/);
    await expect(deviceRequest("cal-d1", "peer.rpc", { to: "cal-d2", env: { ...env, ct: "!!" } })).rejects.toThrow(/invalid channel message/);
    await expect(deviceRequest("cal-d1", "peer.rpc", { to: "cal-d2", env: { ...env, ct: "A".repeat(400_001) } })).rejects.toThrow(/invalid channel message/);
    expect(relayed().length).toBe(0);
    online.delete("cal-d2");
    await expect(deviceRequest("cal-d1", "peer.open", open)).rejects.toThrow(/offline/);
    await expect(deviceRequest("cal-d1", "peer.rpc", { to: "cal-d2", env })).rejects.toThrow(/offline/);
    online.add("cal-d2");
    answer = () => ({ ok: false, error: "invalid request" });
    await expect(deviceRequest("cal-d1", "peer.open", open)).rejects.toThrow(/older Doroko/);
    answer = () => ({ ok: true, result: {} });
    let ok = 0, limited = 0;
    for (let n = 0; n < 125; n++) { try { await deviceRequest("cal-d2", "peer.open", { ...open, to: "cal-d1" }); ok++; } catch (e) { if (/at most 120/.test((e as Error).message)) limited++; } }
    expect(ok).toBe(120); expect(limited).toBe(5);
  });
  test("the old plaintext requests are gone: the server cannot carry a command or a message", async () => {
    for (const m of ["shell.remote", "agent.send"]) await expect(deviceRequest("cal-d1", m, { device: "server", command: "ls", message: "hi" })).rejects.toThrow(/unknown request/);
  });
});

test("what devices keep themselves is not the server's to answer: the list of devices, tasks, files and conversations", async () => {
  for (const m of ["devices.remote", "calendar.create", "calendar.list", "remote.fs", "remote.p2p", "notes.remote", "conversations.remote"]) await expect(deviceRequest("cal-d1", m, { device: "server" })).rejects.toThrow(/unknown request/);
  expect(calls).toEqual([]);
});
