import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText, revocationsText, type AccountCred } from "../shared/account.ts";
import { deviceText, enrollPurpose, type DeviceProof } from "../shared/identity.ts";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-acctkey-"));
const { db } = await import("./db.ts");
const { config } = await import("./config.ts");
const { handleAccountKey } = await import("./accountkey.ts");
const { admitBrowser, authorized, noteRevocations, revocationsOf, whenRevoked } = await import("./auth.ts");
const { dismiss, invite, invited, join: joinAccount, proveDevice } = await import("./devices.ts");
const s = { userId: "77", principalId: "h" };
const call = async (path: string, body?: unknown) => {
  const r = await handleAccountKey(new Request("http://x" + path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), s, path);
  return { status: r?.status, data: await r?.json() as any };
};
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const key = () => { const sk = ed25519.utils.randomSecretKey(); return { pk: hex(ed25519.getPublicKey(sk)), sign: (t: string) => hex(ed25519.sign(new TextEncoder().encode(t), sk)) }; };
type Key = ReturnType<typeof key>;
const root = key(), other = key(), browser = key(), laptop = key();
const wrapped = { salt: "c2FsdA==", iv: "aXZpdml2aXZpdml2", ct: "Y3Q=" };
const cred = (by: Key, pk: string, dev?: string, label = "Chrome"): AccountCred => { const b = { v: 1 as const, acct: root.pk, kind: dev ? "device" as const : "client" as const, pk, ...(dev ? { dev } : {}), label, iat: 1 }; return { ...b, sig: by.sign(credText(b)) }; };
const list = (seq: number, revoked: string[], by = root) => { const b = { v: 1 as const, acct: root.pk, seq, revoked }; return { ...b, sig: by.sign(revocationsText(b)) }; };
const HOST = new URL(config.origin).host, NONCE = "n".repeat(43);
const proof = (k: Key, purpose: string, id: string, c?: AccountCred, origin = config.origin, nonce = NONCE): DeviceProof => ({ id, idpk: k.pk, origin, sig: k.sign(deviceText(purpose, origin, nonce, id, k.pk)), ...(c ? { cred: c } : {}) });

test("the server keeps only the recovery copy, and goes by what the root signed", async () => {
  expect((await call("/api/account/key")).data.rootPk).toBeNull();
  db.query("INSERT INTO account_keys(user_id, root_pk, wrapped, created_at) VALUES(77,?,?,1)").run(root.pk, JSON.stringify(wrapped));
  expect(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name).filter((n) => /device|cred|enroll/.test(n))).toEqual([]);
  const got = (await call("/api/account/key")).data;
  expect(got).toMatchObject({ rootPk: root.pk, wrapped, revoked: null });
  expect(got.creds).toBeUndefined();

  expect(admitBrowser(root.pk, cred(other, browser.pk))).toBeNull();
  expect(authorized(root.pk, browser.pk)).toBeNull(); // not seen yet
  expect(admitBrowser(root.pk, cred(root, browser.pk))?.userId).toBe("77");
  expect(authorized(root.pk, browser.pk)?.userId).toBe("77");
  expect(admitBrowser(root.pk, cred(root, laptop.pk, "dev-1"))).toBeNull(); // a device is no browser
});

test("a device is let in by its credential, for this server, this challenge and this purpose only", () => {
  const c = cred(root, laptop.pk, "dev-1", "Laptop"), good = proof(laptop, "connect", "dev-1", c);
  expect(proveDevice(good, "connect", NONCE, HOST)).toEqual({ owner: "77", root: root.pk, id: "dev-1", idpk: laptop.pk, name: "Laptop", member: true });
  const bad: [DeviceProof, string?, string?][] = [
    [good, "update:x:y"], [good, "connect", "m".repeat(43)], // replayed for something else
    [proof(laptop, "connect", "dev-2", c)], [proof(other, "connect", "dev-1", c)], // someone else's credential
    [proof(laptop, "connect", "dev-1", cred(other, laptop.pk, "dev-1"))], [proof(laptop, "connect", "dev-1", cred(root, laptop.pk))],
    [proof(laptop, "connect", "dev-1", c, "https://evil.example")], [proof(laptop, "connect", "dev-1")],
  ];
  for (const [p, purpose = "connect", nonce = NONCE] of bad) expect(proveDevice(p, purpose, nonce, HOST)).toBe("unknown");
});

test("a new device joins with a one-time token, as a guest until its credential is signed", () => {
  const { token, id } = invite("77"), purpose = enrollPurpose(new Bun.CryptoHasher("sha256").update(token).digest("hex")), none = () => undefined, box = key();
  const j = (p: DeviceProof, t = token, online: (o: string, d: string) => string | undefined = none) => joinAccount(t, "Box", p, NONCE, HOST, online);
  expect(invited("77", id)).toEqual({ device: null }); expect(invited("78", id)).toBeNull();
  expect(j(proof(box, purpose, "box-1"), "nope")).toBeNull();
  expect(j(proof(box, "connect", "box-1"))).toBeNull();
  expect(j(proof(box, purpose, "dev-1"), token, () => laptop.pk)).toBe("taken"); // another device is connected under that id
  expect(j(proof(box, purpose, "box-1"))).toEqual({ owner: "77", id: "box-1", member: false });
  expect(j(proof(key(), purpose, "box-2"))).toBeNull(); // once
  expect(invited("77", id)).toEqual({ device: "box-1" });
  expect(proveDevice(proof(box, "connect", "box-1"), "connect", NONCE, HOST)).toMatchObject({ owner: "77", member: false });
  expect(proveDevice(proof(box, "connect", "box-9"), "connect", NONCE, HOST)).toBe("unknown");
  expect(proveDevice(proof(box, "connect", "box-1", cred(root, box.pk, "box-1", "Box")), "connect", NONCE, HOST)).toMatchObject({ member: true });
  expect(dismiss("78", "box-1")).toBe(false); expect(dismiss("77", "box-1")).toBe(true);
  expect(proveDevice(proof(box, "connect", "box-1"), "connect", NONCE, HOST)).toBe("unknown");
});

test("removed keys: any newer list of the root counts at once, and none takes a key back", async () => {
  const told: string[] = [];
  whenRevoked((r) => { told.push(r); });
  expect((await call("/api/account/key/revocations", { revoked: list(1, [browser.pk], other) })).status).toBe(409);
  expect((await call("/api/account/key/revocations", { revoked: list(1, [browser.pk]) })).status).toBe(200);
  expect(told).toEqual([root.pk]);
  expect(authorized(root.pk, browser.pk)).toBeNull();
  expect(admitBrowser(root.pk, cred(root, browser.pk))).toBeNull(); // revoked stays revoked
  expect((await call("/api/account/key/revocations", { revoked: list(1, [browser.pk]) })).status).toBe(409); // only newer lists
  expect(noteRevocations(root.pk, list(2, [laptop.pk]))).toBe(false);
  expect(noteRevocations(root.pk, list(2, [browser.pk, laptop.pk]))).toBe(true); // brought along by a device
  expect(revocationsOf(root.pk)?.seq).toBe(2);
  expect(proveDevice(proof(laptop, "connect", "dev-1", cred(root, laptop.pk, "dev-1")), "connect", NONCE, HOST)).toBe("removed");
  const { token } = invite("77"), purpose = enrollPurpose(new Bun.CryptoHasher("sha256").update(token).digest("hex"));
  expect(joinAccount(token, "Laptop", proof(laptop, purpose, "dev-1"), NONCE, HOST, () => undefined)).toBe("revoked"); // it needs a new key
  expect(joinAccount(token, "Laptop", proof(key(), purpose, "dev-1"), NONCE, HOST, () => undefined)).toMatchObject({ id: "dev-1", member: false });
});
