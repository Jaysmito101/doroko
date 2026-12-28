// Post-quantum signatures end to end: the real browser key code, the real server storage and a real device's account state, with the
// transport between them replaced by direct calls. Covers an account from before them being switched over, and what is refused afterwards.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";

const tmp = mkdtempSync(join(tmpdir(), "doroko-pq-"));
const saved = Object.fromEntries(["LOCALAPPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE", "DOROKO_DATA"].map((k) => [k, process.env[k]]));
for (const k of Object.keys(saved)) process.env[k] = tmp;
const g = globalThis as any, hadIdb = g.indexedDB, hadLocation = g.location;
/** Just enough IndexedDB for this browser's own record (it keeps CryptoKeys as they are) and the copy of the server's. */
let record: any, copy: any;
const later = (o: any, f: string) => { queueMicrotask(() => o[f]?.()); return o; };
/** The app's other cache (web/chats-cache.ts), as plain records by their key. */
const others = new Map<string, any>();
const otherDb = { close() {}, transaction: () => {
  const t: any = { objectStore: (s: string) => { const put = (v: any) => { others.set(s + (v.id ?? v.deviceId), v); later(t, "oncomplete"); }; return { get: (id: string) => later({ result: others.get(s + id) }, "onsuccess"), put, add: put }; } };
  return t;
} };
g.indexedDB = { open: (name: string) => later({ result: name !== "doroko-account" ? otherDb : { close() {}, objectStoreNames: { contains: () => true }, transaction: () => {
  const t: any = { objectStore: () => ({ get: (id: string) => later({ result: id === "server" ? copy : record }, "onsuccess"), put: (v: any) => { if (v.id === "server") copy = v; else record = v; later(t, "oncomplete"); }, delete: () => { copy = undefined; later(t, "oncomplete"); } }) };
  return t;
} } }, "onsuccess") };
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  g.indexedDB = hadIdb; if (hadLocation === undefined) delete g.location; else g.location = hadLocation;
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const { configDir } = await import("../daemon/paths.ts");
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "config.json"), JSON.stringify({ server: "http://localhost:1", deviceId: "devA", secret: "x".repeat(40) }));
// a device from before post-quantum signatures: its identity file has only the Ed25519 key
writeFileSync(join(configDir(), "identity.json"), JSON.stringify({ v: 1, secret: "7".repeat(64) }));
const device = await import("../daemon/account.ts");
const { identity, replica } = await import("../daemon/peerruntime.ts");
const { authFor } = await import("../daemon/dashauth.ts");
const { config } = await import("../server/config.ts");
g.location = { origin: config.origin };
// the database of a server from before 0.5.15, which still listed browsers, devices and removed keys
const { Database } = await import("bun:sqlite"), before = new Database(join(config.dataDir, "doroko-keys.db"), { create: true });
before.exec(`CREATE TABLE IF NOT EXISTS account_keys (user_id TEXT PRIMARY KEY NOT NULL, root_pk TEXT NOT NULL UNIQUE, wrapped TEXT NOT NULL, revoked TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS account_creds (user_id TEXT NOT NULL, pk TEXT NOT NULL, cred TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, pk));
  CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, os TEXT NOT NULL, arch TEXT NOT NULL, version TEXT NOT NULL DEFAULT '', secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL)`);
// other tests of this run may have opened it first, as a new server does
for (const c of ["devices ADD COLUMN protocol INTEGER NOT NULL DEFAULT 1", "devices ADD COLUMN idpk TEXT NOT NULL DEFAULT ''", "account_keys ADD COLUMN revoked TEXT"]) { try { before.exec("ALTER TABLE " + c); } catch { /* already there */ } }
before.close();
const store = await import("../server/db.ts");
store.openStored(); // other tests of this run may have started without one
const db = store.db!;
const { handleAccountKey } = await import("../server/accountkey.ts");
const { identity: identityApi } = await import("../server/identity.ts");
const { handlePair } = await import("../server/pair.ts");
const { userIdOf } = await import("../server/auth.ts");
const { offer } = await import("../server/recovery.ts");
const { newDeviceCode, recoveryFile, sealHandover } = await import("../shared/recovery.ts");
const A = await import("./accountkey.ts");
const { accountCode, clientProofText, credText, inboxText, parseAccountCode, pqRootHash, revocationsText } = await import("../shared/account.ts");
const { handshakeText } = await import("../shared/dashauth.ts");
const { acceptKeyExchange, initiateKeyExchange } = await import("../shared/pqc.ts");
const { validateRpc } = await import("../shared/rpc.ts");

const kx = initiateKeyExchange();
let userId = "", noPq = false;
/** Rows the server has of the account, in any table. */
const stored = () => ["account_keys", "account_creds", "devices"].reduce((n, t) => n + (db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE ${t === "devices" ? "owner_id" : "user_id"} = ?`).get(userId) as any).n, 0);
A.configureAccountKey(async (path, method = "GET", body) => {
  const req = new Request(config.origin + path, method === "GET" ? {} : { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const s = { userId, principalId: "p" };
  const r = path.startsWith("/api/identity/") ? await identityApi(req, path, "ip") : await handleAccountKey(req, { ...s, principalId: record?.clientPk }, path.split("?")[0]!) ?? await handlePair(req, s, path);
  const data = await r!.json() as any;
  if (noPq && path.startsWith("/api/account/key")) data.pq = null;
  return { ok: r!.ok, status: r!.status, data };
}, async (_dev, method, raw) => {
  const p = validateRpc(method, JSON.parse(JSON.stringify(raw))) as any;
  if (!p) throw new Error("invalid request");
  return JSON.parse(JSON.stringify(method === "account.record" ? device.record(p) : device.revoke(p.revoked)));
}, async (_dev, method, raw) => {
  const p = validateRpc(method, JSON.parse(JSON.stringify(raw))) as any; // exactly what would cross the wire
  if (!p) throw new Error("invalid request");
  const result = method === "account.pin" ? device.pin(p.cred, p.revoked, p.inbox, p.pqRoot) : p.challenge ? { proof: device.pairProof(p.challenge) } : device.status();
  return { result: JSON.parse(JSON.stringify(result)), idpk: identity().publicHex };
});
const signKey = async (key: CryptoKey, text: string) => Buffer.from(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(text))).toString("hex");
/** The device's own check of a session, with the proof as it arrives. */
const admits = async () => { device.requireClient(JSON.parse(JSON.stringify(await A.proofFor("devA", "rpc", kx.offer))), "rpc", kx.offer); };
const handshake = async () => { const { answer } = await acceptKeyExchange(kx.offer); return { auth: authFor("rpc", answer.sid, kx.offer, answer)!, text: handshakeText("rpc", "devA", answer.sid, kx.offer, answer) }; };
const reaches = async () => { const { auth, text } = await handshake(); return A.checkDeviceAccount("devA", auth.idpk, auth.cred, text, auth.pq); };

test("an existing account switches over once, its device is upgraded, and Ed25519 alone stops being enough", async () => {
  // the account and device as they were before: everything the root signed carries only Ed25519
  const { code, copy: made } = await A.createAccountKey();
  const full = record, rootPk: string = full.rootPk;
  userId = userIdOf(rootPk);
  const oldCred = { ...full.cred }; delete oldCred.pq;
  record = { ...full, cred: oldCred }; delete record.pq;
  const inbox = made.inbox!;
  const body = { v: 1 as const, acct: rootPk, seq: 1, revoked: ["d".repeat(64)] }, oldList = { ...body, sig: await signKey(full.root, revocationsText(body)) };
  const devBody = { v: 1 as const, acct: rootPk, kind: "device" as const, pk: identity().publicHex, dev: "devA", label: "laptop", iat: 1 };
  const oldDevice = { ...devBody, sig: await signKey(full.root, credText(devBody)) };
  const oldInbox = { ...inbox.record }; delete oldInbox.pq;
  db.query("INSERT INTO account_keys (user_id, root_pk, wrapped, inbox, revoked, created_at) VALUES (?,?,?,?,?,1)").run(userId, rootPk, JSON.stringify(made.wrapped), JSON.stringify({ ...inbox, record: oldInbox }), JSON.stringify(oldList));
  const gone = { ...devBody, pk: "a".repeat(64), dev: "devB", label: "sold" }, goneCred = { ...gone, sig: await signKey(full.root, credText(gone)) }; // removed on the server, which only deleted its row
  for (const x of [oldCred, goneCred]) db.query("INSERT INTO account_creds (user_id, pk, cred, at) VALUES (?,?,?,1)").run(userId, x.pk, JSON.stringify(x));
  db.query("INSERT INTO devices (id, owner_id, name, os, arch, secret_hash, created_at) VALUES ('devA',?,'laptop','linux','x64','h',1)").run(userId);
  db.query("INSERT INTO account_creds (user_id, pk, cred, at) VALUES (?,?,?,1)").run(userId, oldDevice.pk, JSON.stringify(oldDevice));
  copy = { v: { rootPk, wrapped: null, pq: null, inbox: null, revoked: null } }; await reloadBrowser(); // a browser that comes from before, too
  // it takes along who belonged to the account, and signs what the server had only noted
  await A.serverKey(true);
  for (let i = 0; i < 100 && !copy?.v.moved; i++) await Bun.sleep(10);
  expect(copy.v.creds.map((x: any) => x.label).sort()).toEqual([oldCred.label, "laptop"].sort());
  expect([...copy.v.revoked.revoked].sort()).toEqual(["a".repeat(64), "d".repeat(64)]);
  expect((await A.accountDevices()).devices).toEqual([{ id: "devA", name: "laptop", pk: oldDevice.pk }]);
  device.trust(accountCode(rootPk, null));
  device.pin(oldDevice, oldList, oldInbox);

  // the copy the server had becomes one signed by the account, which the device keeps from now on
  for (let i = 0; i < 100 && !copy?.v.copy; i++) await Bun.sleep(10);
  const adopted = copy.v.copy;
  expect(adopted).toMatchObject({ acct: rootPk, wrapped: made.wrapped, inbox: { wrapped: inbox.wrapped } }); expect(adopted.pq).toBeUndefined();
  expect(await A.recoveryState()).toMatchObject({ here: true, devices: [], onServer: true });
  await expect(A.forgetServerCopy(code)).rejects.toThrow(/None of your devices/);
  await A.syncAccount("devA");
  expect(replica().snapshot().recovery).toEqual(adopted);
  expect((await A.recoveryState()).devices).toEqual(["devA"]);

  expect(await A.localState()).toMatchObject({ trusted: true, hasRoot: true, pq: false });
  await admits(); expect(await reaches()).toBe(true); // works as before
  const oldProof = await A.proofFor("devA", "rpc", kx.offer);
  expect(oldProof!.pq).toBeUndefined();

  // a wrong code changes nothing
  await expect(A.enablePostQuantum("AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA")).rejects.toThrow(/recovery code/);
  expect((await A.serverKey(true)).pq).toBeNull();

  await A.enablePostQuantum(code);
  expect(await A.localState()).toMatchObject({ trusted: true, hasRoot: true, pq: true, pqPending: ["devA"] });
  await expect(A.enablePostQuantum(code)).rejects.toThrow(/already/);

  // the next session tells the device; the browser still takes the device it had authorized, and upgrades it by itself
  device.setPqRoot(await A.currentPqRoot());
  expect(replica().snapshot().recovery).toBeUndefined(); // the old copy would not bring the account back any more
  await admits();
  expect(() => device.requireClient(oldProof, "rpc", kx.offer)).toThrow(/trusted/);
  expect(() => device.revoke({ ...body, seq: 9, revoked: [], sig: "0".repeat(128) })).toThrow();
  const empty = { ...body, seq: 9, revoked: [] };
  const forged = { ...empty, sig: await signKey(full.root, revocationsText(empty)) };
  expect(() => device.revoke(forged)).toThrow(); // someone who broke only Ed25519 cannot un-revoke
  expect([...device.state()!.revoked!.revoked].sort()).toEqual(["a".repeat(64), "d".repeat(64)]); // and the old list was not lost on the way
  expect(await reaches()).toBe(true);
  await A.upgradeDevice("devA"); // (joins the upgrade that session started)
  expect((await A.localState()).pqPending).toEqual([]);
  expect(device.status()).toMatchObject({ pq: true });
  expect(device.state()!.revoked!.seq).toBe(3);
  expect(device.state()!.inbox!.pq).toBeDefined();

  // from here the device must sign with its post-quantum key, over this very handshake
  await admits(); expect(await reaches()).toBe(true);
  const h = await handshake(), other = await handshake();
  await expect(A.checkDeviceAccount("devA", h.auth.idpk, h.auth.cred, h.text, undefined)).rejects.toThrow(/not authorized/);
  await expect(A.checkDeviceAccount("devA", h.auth.idpk, h.auth.cred, h.text, other.auth.pq)).rejects.toThrow(/not authorized/);
  await expect(A.checkDeviceAccount("devA", h.auth.idpk, oldDevice, h.text, h.auth.pq)).rejects.toThrow(/post-quantum/);
  expect(() => device.pin(oldDevice)).toThrow(/post-quantum/);
  expect(() => device.requireClient({ cred: record.cred, sig: oldProof!.sig }, "rpc", kx.offer)).toThrow();
  const badInbox = { v: 1 as const, acct: rootPk, pub: { ...oldInbox.pub, x25519: "A".repeat(43) + "=" } };
  expect(device.setInbox({ ...badInbox, sig: await signKey(full.root, inboxText(badInbox)) })).toBe(false);

  // the seed that was added to the device's identity file stays the same, and the old key was kept
  const file = JSON.parse(readFileSync(join(configDir(), "identity.json"), "utf8"));
  expect(file.secret).toBe("7".repeat(64)); expect(file.pqSeed).toMatch(/^[0-9a-f]{64}$/);

  // revoking still works, and reaches the device with both signatures
  const list = await A.revoke(["e".repeat(64)]);
  expect(device.revoke(JSON.parse(JSON.stringify(list)))).toEqual({ seq: 4 });

  // the device has the new recovery copy too, so what the server still has can go: only with the right code
  await A.syncAccount("devA");
  expect(replica().snapshot().recovery!.pq!.record.pk).toBe(record.pq.root.pk);
  await expect(A.forgetServerCopy("AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA")).rejects.toThrow(/recovery code/);
  expect(stored()).toBeGreaterThan(0);
  await A.forgetServerCopy(code);
  expect(stored()).toBe(0);
  expect((await A.serverKey(true)).wrapped).toEqual(made.wrapped); // this browser has it
  expect(await A.recoveryState()).toMatchObject({ here: true, onServer: false });
}, 30_000);

test("another browser joins by approval, and by recovery code; without either it is not trusted", async () => {
  const owner = record, k = await A.serverKey(true);
  record = undefined; await reloadBrowser();
  const abort = new AbortController();
  const pending = await A.requestApproval(abort.signal);
  const joining = record;
  record = owner; await reloadBrowser();
  const [req] = await A.pendingApprovals();
  // The two browsers share this test's one storage, so the approval answers itself through the real mailbox while the owner's record is loaded.
  const approve = A.approveBrowser(req!, pending.code, abort.signal);
  await approve;
  record = joining; await reloadBrowser();
  await pending.done;
  expect(record.cred.pq).toBeDefined(); expect(record.root).toBeUndefined(); expect(record.pq.root.pk).toBe(k.pq!.record.pk);
  expect(await A.localState()).toMatchObject({ trusted: true, hasRoot: false, pq: true });
  await admits(); expect(await reaches()).toBe(true);

  // the server cannot talk a browser out of what it knows
  noPq = true;
  await A.serverKey(true);
  const h = await handshake();
  await expect(A.checkDeviceAccount("devA", h.auth.idpk, h.auth.cred, h.text, undefined)).rejects.toThrow();
  noPq = false;

  // a browser whose credential has no post-quantum part is no longer trusted
  const { pq: _pq, ...classical } = record.cred;
  record = { ...record, cred: classical }; delete record.pq; await reloadBrowser(); await A.serverKey(true);
  expect(await A.localState()).toMatchObject({ trusted: false, pq: true });
}, 60_000);

test("a new account has them from the start: the account code carries the key, and the device takes no other", async () => {
  record = undefined; await reloadBrowser(); device.reset();
  const { code, copy: made } = await A.createAccountKey();
  userId = userIdOf(record.rootPk);
  expect(stored()).toBe(0); expect(await A.recoveryState()).toEqual({ here: true, devices: [], file: false, onServer: false });
  expect(await A.localState()).toMatchObject({ trusted: true, hasRoot: true, pq: true, pqPending: [] });
  const acctCode = (await A.myAccountCode())!;
  expect(parseAccountCode(acctCode)).toEqual({ acct: record.rootPk, pqHash: pqRootHash(record.pq.root.pk) });
  const { pairing } = device.trust(acctCode);
  const step = await A.pairDevice("devA", "laptop");
  if (step.step !== "confirm") throw new Error("expected the pairing code step");
  await step.finish(pairing);
  expect(device.status()).toMatchObject({ pq: true });
  await admits(); expect(await reaches()).toBe(true);

  // a device told one post-quantum key does not take a record for another, or none
  const cred = device.state()!.cred, sk = ed25519.utils.randomSecretKey();
  device.reset(); device.trust(acctCode);
  expect(() => device.pin(cred)).toThrow(/post-quantum key is not the one/);
  expect(() => device.pin(cred, undefined, undefined, { ...record.pq.root, sig: Buffer.from(ed25519.sign(new Uint8Array(3), sk)).toString("hex") })).toThrow(/post-quantum key is not the one/);
  device.pin(cred, undefined, undefined, record.pq.root);

  // the recovery code brings back both halves of the root in a fresh browser
  const root = record.pq.root.pk, file = recoveryFile(made);
  await A.syncAccount("devA");
  const { copy: kept } = { copy: replica().snapshot().recovery! };
  expect(kept).toEqual(made);
  record = undefined; await reloadBrowser();
  await expect(A.trustWithRecoveryCode(code, true)).rejects.toThrow(/Your devices keep/);
  const wrong = "AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA", once = newDeviceCode(), { id, sealed } = await sealHandover(once, { copy: kept });
  await expect(A.trustWithRecoveryCode(code, true, { device: once })).rejects.toThrow(/Nothing is waiting/);
  offer("devA", id, sealed);
  await expect(A.trustWithRecoveryCode(wrong, true, { device: once })).rejects.toThrow(/does not open/);
  await A.trustWithRecoveryCode(code, true, { device: once.toLowerCase().replaceAll("-", " ") }); // fetched once, and still there after the typo
  expect(record.pq.root.pk).toBe(root); expect(copy.v.copy).toEqual(made);
  record = undefined; await reloadBrowser();
  await expect(A.trustWithRecoveryCode(code, true, { device: once })).rejects.toThrow(/Nothing is waiting/);
  await expect(A.trustWithRecoveryCode(code, true, { file: file.replace(/"iat": \d+/, '"iat": 5') })).rejects.toThrow(/recovery file/);
  await A.trustWithRecoveryCode(code, true, { file });
  expect(record.pq.root.pk).toBe(root);
  expect(await A.localState()).toMatchObject({ trusted: true, hasRoot: true, pq: true });
  await admits(); expect(await reaches()).toBe(true);
}, 30_000);

/** accountkey.ts caches the record: clearIdentity resets that, and the record under test is put back. */
async function reloadBrowser() {
  const keep = record;
  await A.clearIdentity();
  Object.assign(cachedRecord(), keep ?? {});
  record = keep ?? { id: "me" };
}
/** The object clearIdentity just stored is the one it caches, so filling it in is loading it. */
function cachedRecord() { return record; }

test("with the server away, what it last said opens the app, with the recovery copy; changes still wait for it", async () => {
  const live = await A.serverKey(true);
  await Bun.sleep(5);
  expect(copy.v.rootPk).toBe(live.rootPk);
  expect(copy.v.wrapped).toBeNull(); expect(copy.v.copy.wrapped).toEqual(live.wrapped);
  const kept = copy;
  await reloadBrowser(); copy = kept; // the app opened again, in the same browser
  const away = async () => { throw Object.assign(new Error("away"), { name: "ServerAway" }); };
  A.configureAccountKey(away, async () => null as any, async () => { throw new Error("no"); });
  const real = Date.now; Date.now = () => real() + 120_000; // whatever is in memory is old by now
  try {
    expect((await A.serverKey()).rootPk).toBe(live.rootPk);
    await expect(A.serverKey(true)).rejects.toThrow("away");
  } finally { Date.now = real; }
  await A.clearIdentity();
  expect(copy).toBeUndefined();
});
