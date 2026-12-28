import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-cal-"));
const { deviceRequest, initDeviceRequests } = await import("./devicerequests.ts");
const { initiateKeyExchange } = await import("../shared/pqc.ts");

type Peer = import("./devicerequests.ts").Peer;
type Call = { dev: string; method: string; params: any };
const peer = (owner: string, id: string, name: string): Peer => ({ owner, id, name, idpk: "b".repeat(64) });
const D: Record<string, Peer> = { "cal-d1": peer("951", "cal-d1", "laptop"), "cal-d2": peer("951", "cal-d2", "server"), "cal-x": peer("952", "cal-x", "other") };
const ask = (from: string, method: string, params: unknown) => deviceRequest(D[from]!, method, params);
let calls: Call[] = [], online = new Set<string>();
let answer: (c: Call) => { ok: boolean; result?: unknown; error?: string };
beforeEach(() => {
  calls = []; online = new Set(["cal-d1", "cal-d2", "cal-x"]);
  answer = () => ({ ok: true, result: null });
  initDeviceRequests({ call: async (to, method, params) => { const c = { dev: to.id, method, params }; calls.push(c); return answer(c); }, online: (owner) => Object.values(D).filter((d) => d.owner === owner && online.has(d.id)) });
});
afterAll(() => initDeviceRequests(null));

describe("encrypted channels between devices (the server only relays)", () => {
  const hs = initiateKeyExchange();
  const open = { to: "cal-d2", offer: hs.offer, sig: "a".repeat(128) };
  const env = { sid: "0123456789abcdef", seq: 1, iv: "AAAAAAAAAAAAAAAA", ct: "A".repeat(40) };
  const relayed = () => calls.filter((c) => c.method === "peer.open" || c.method === "peer.rpc");
  test("mesh roster includes only online siblings with keys", async () => {
    expect(await ask("cal-d1", "peer.roster", {})).toEqual([{ id: "cal-d2", idpk: "b".repeat(64), name: expect.any(String) }]);
    online.delete("cal-d2");
    expect(await ask("cal-d1", "peer.roster", {})).toEqual([]);
  });
  test("peer.key tells a device another device's id, name and public key, within the account only", async () => {
    expect(await ask("cal-d1", "peer.key", { name: "SERVER" })).toEqual({ id: "cal-d2", name: "server", idpk: "b".repeat(64) });
    expect(await ask("cal-d2", "peer.key", { id: "cal-d1" })).toMatchObject({ id: "cal-d1", name: "laptop" });
    await expect(ask("cal-d1", "peer.key", { name: "other" })).rejects.toThrow(/no such device/);   // another account's device
    await expect(ask("cal-d1", "peer.key", { id: "cal-x" })).rejects.toThrow(/no such device/);
    await expect(ask("cal-d1", "peer.key", {})).rejects.toThrow(/no such device/);
  });
  test("peer.open and peer.rpc forward opaque blobs to the target with the SERVER's word on who sent them", async () => {
    answer = (c) => c.method === "peer.open" ? { ok: true, result: { answer: "opaque", sig: "s" } } : c.method === "peer.rpc" ? { ok: true, result: { sid: "x", env: "reply" } } : { ok: true, result: null };
    expect(await ask("cal-d1", "peer.open", { ...open, from: "cal-x" })).toEqual({ answer: "opaque", sig: "s" }); // a claimed "from" is ignored
    expect(await ask("cal-d1", "peer.rpc", { to: "cal-d2", env })).toEqual({ sid: "x", env: "reply" });
    const [o, r] = relayed();
    expect(o).toMatchObject({ dev: "cal-d2", method: "peer.open", params: { from: "cal-d1", offer: hs.offer, sig: "a".repeat(128) } });
    expect(r).toMatchObject({ dev: "cal-d2", method: "peer.rpc", params: { from: "cal-d1", env } });
  });
  test("only the owner's OTHER online devices, only well-formed blobs, and limits", async () => {
    answer = () => ({ ok: true, result: {} });
    await expect(ask("cal-d1", "peer.open", { ...open, to: "cal-d1" })).rejects.toThrow(/no such device/);
    await expect(ask("cal-d1", "peer.open", { ...open, to: "cal-x" })).rejects.toThrow(/offline/) /* it exists for its own account only */;
    await expect(ask("cal-d1", "peer.rpc", { to: "cal-x", env })).rejects.toThrow(/offline/);
    await expect(ask("cal-d1", "peer.open", { ...open, sig: "short" })).rejects.toThrow(/invalid channel request/);
    await expect(ask("cal-d1", "peer.open", { ...open, offer: { mlkemPk: "x" } })).rejects.toThrow(/invalid channel request/);
    await expect(ask("cal-d1", "peer.rpc", { to: "cal-d2", env: { ...env, ct: "!!" } })).rejects.toThrow(/invalid channel message/);
    await expect(ask("cal-d1", "peer.rpc", { to: "cal-d2", env: { ...env, ct: "A".repeat(400_001) } })).rejects.toThrow(/invalid channel message/);
    expect(relayed().length).toBe(0);
    online.delete("cal-d2");
    await expect(ask("cal-d1", "peer.open", open)).rejects.toThrow(/offline/);
    await expect(ask("cal-d1", "peer.rpc", { to: "cal-d2", env })).rejects.toThrow(/offline/);
    online.add("cal-d2");
    answer = () => ({ ok: false, error: "invalid request" });
    await expect(ask("cal-d1", "peer.open", open)).rejects.toThrow(/older Doroko/);
    answer = () => ({ ok: true, result: {} });
    let ok = 0, limited = 0;
    for (let n = 0; n < 125; n++) { try { await ask("cal-d2", "peer.open", { ...open, to: "cal-d1" }); ok++; } catch (e) { if (/at most 120/.test((e as Error).message)) limited++; } }
    expect(ok).toBe(120); expect(limited).toBe(5);
  });
  test("the old plaintext requests are gone: the server cannot carry a command or a message", async () => {
    for (const m of ["shell.remote", "agent.send"]) await expect(ask("cal-d1", m, { device: "server", command: "ls", message: "hi" })).rejects.toThrow(/unknown request/);
  });
});

test("what devices keep themselves is not the server's to answer: the list of devices, tasks, files and conversations", async () => {
  for (const m of ["devices.remote", "calendar.create", "calendar.list", "remote.fs", "remote.p2p", "notes.remote", "conversations.remote"]) await expect(ask("cal-d1", m, { device: "server" })).rejects.toThrow(/unknown request/);
  expect(calls).toEqual([]);
});

test("the owner's choice about the server's relay: devices bring it along, and the latest one counts", async () => {
  const { relayChoice } = await import("./relaychoice.ts"), at = Date.now() - 1000;
  expect(await ask("cal-d1", "relay", {})).toMatchObject({ choice: { on: false, at: 0 } });
  await ask("cal-d1", "relay", { mine: { on: true, at } });
  expect(await ask("cal-d2", "relay", { mine: { on: false, at: at - 5 } })).toMatchObject({ choice: { on: true, at } }); // an older one changes nothing, and is told the newer
  await ask("cal-d2", "relay", { mine: { on: false, at: Date.now() + 3600_000 } }); // from a clock that is wrong
  expect(relayChoice("951")).toEqual({ on: true, at });
  expect(relayChoice("952").on).toBe(false);
});
