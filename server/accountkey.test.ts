import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText, pqRootText, revocationsText, type AccountCred } from "../shared/account.ts";
import { newPqSeed, pqSigner } from "../shared/pqsig.ts";
import { MAX_SEALED, forgetText } from "../shared/recovery.ts";
import { deviceText, enrollPurpose, type DeviceProof } from "../shared/identity.ts";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-acctkey-"));
const { config } = await import("./config.ts");
const { handleAccountKey } = await import("./accountkey.ts");
const { admitBrowser, authorized, notePqRoot, pqRootOf, userIdOf, noteRevocations, revocationsOf, whenRevoked } = await import("./auth.ts");
const { dismiss, invite, invited, join: joinAccount, proveDevice } = await import("./devices.ts");
const call = async (path: string, body?: unknown) => {
  const r = await handleAccountKey(new Request("http://x" + path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), s, path);
  return { status: r?.status, data: await r?.json() as any };
};
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const key = () => { const sk = ed25519.utils.randomSecretKey(); return { pk: hex(ed25519.getPublicKey(sk)), sign: (t: string) => hex(ed25519.sign(new TextEncoder().encode(t), sk)) }; };
type Key = ReturnType<typeof key>;
const root = key(), other = key(), browser = key(), laptop = key();
const me = userIdOf(root.pk), s = { userId: me, principalId: "h" };
const cred = (by: Key, pk: string, dev?: string, label = "Chrome"): AccountCred => { const b = { v: 1 as const, acct: root.pk, kind: dev ? "device" as const : "client" as const, pk, ...(dev ? { dev } : {}), label, iat: 1 }; return { ...b, sig: by.sign(credText(b)) }; };
const list = (seq: number, revoked: string[], by = root) => { const b = { v: 1 as const, acct: root.pk, seq, revoked }; return { ...b, sig: by.sign(revocationsText(b)) }; };
const HOST = new URL(config.origin).host, NONCE = "n".repeat(43);
const proof = (k: Key, purpose: string, id: string, c?: AccountCred, origin = config.origin, nonce = NONCE): DeviceProof => ({ id, idpk: k.pk, origin, sig: k.sign(deviceText(purpose, origin, nonce, id, k.pk)), ...(c ? { cred: c } : {}) });

test("the server stores nothing, and goes by what the root signed", async () => {
  expect((await call("/api/account/key")).status).toBe(401); // nobody showed anything of that account yet

  expect(admitBrowser(root.pk, cred(other, browser.pk))).toBeNull();
  expect(authorized(root.pk, browser.pk)).toBeNull(); // not seen yet
  expect(admitBrowser(root.pk, cred(root, browser.pk))?.userId).toBe(me);
  expect(authorized(root.pk, browser.pk)?.userId).toBe(me);
  expect((await call("/api/account/key")).data).toMatchObject({ rootPk: root.pk, wrapped: null, inbox: null, pq: null, revoked: null });
  expect(admitBrowser(root.pk, cred(root, laptop.pk, "dev-1"))).toBeNull(); // a device is no browser
});

test("a device is let in by its credential, for this server, this challenge and this purpose only", () => {
  const c = cred(root, laptop.pk, "dev-1", "Laptop"), good = proof(laptop, "connect", "dev-1", c);
  expect(proveDevice(good, "connect", NONCE, HOST)).toEqual({ owner: me, root: root.pk, id: "dev-1", idpk: laptop.pk, name: "Laptop", member: true });
  const bad: [DeviceProof, string?, string?][] = [
    [good, "update:x:y"], [good, "connect", "m".repeat(43)], // replayed for something else
    [proof(laptop, "connect", "dev-2", c)], [proof(other, "connect", "dev-1", c)], // someone else's credential
    [proof(laptop, "connect", "dev-1", cred(other, laptop.pk, "dev-1"))], [proof(laptop, "connect", "dev-1", cred(root, laptop.pk))],
    [proof(laptop, "connect", "dev-1", c, "https://evil.example")], [proof(laptop, "connect", "dev-1")],
  ];
  for (const [p, purpose = "connect", nonce = NONCE] of bad) expect(proveDevice(p, purpose, nonce, HOST)).toBe("unknown");
});

test("a new device joins with a one-time token, as a guest until its credential is signed", () => {
  const { token, id } = invite(me), purpose = enrollPurpose(new Bun.CryptoHasher("sha256").update(token).digest("hex")), none = () => undefined, box = key();
  const j = (p: DeviceProof, t = token, online: (o: string, d: string) => string | undefined = none) => joinAccount(t, "Box", p, NONCE, HOST, online);
  expect(invited(me, id)).toEqual({ device: null }); expect(invited("78", id)).toBeNull();
  expect(j(proof(box, purpose, "box-1"), "nope")).toBeNull();
  expect(j(proof(box, "connect", "box-1"))).toBeNull();
  expect(j(proof(box, purpose, "dev-1"), token, () => laptop.pk)).toBe("taken"); // another device is connected under that id
  expect(j(proof(box, purpose, "box-1"))).toEqual({ owner: me, id: "box-1", member: false });
  expect(j(proof(key(), purpose, "box-2"))).toBeNull(); // once
  expect(invited(me, id)).toEqual({ device: "box-1" });
  expect(proveDevice(proof(box, "connect", "box-1"), "connect", NONCE, HOST)).toMatchObject({ owner: me, member: false });
  expect(proveDevice(proof(box, "connect", "box-9"), "connect", NONCE, HOST)).toBe("unknown");
  expect(proveDevice(proof(box, "connect", "box-1", cred(root, box.pk, "box-1", "Box")), "connect", NONCE, HOST)).toMatchObject({ member: true });
  expect(dismiss("78", "box-1")).toBe(false); expect(dismiss(me, "box-1")).toBe(true);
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
  const { token } = invite(me), purpose = enrollPurpose(new Bun.CryptoHasher("sha256").update(token).digest("hex"));
  expect(joinAccount(token, "Laptop", proof(laptop, purpose, "dev-1"), NONCE, HOST, () => undefined)).toBe("revoked"); // it needs a new key
  expect(joinAccount(token, "Laptop", proof(key(), purpose, "dev-1"), NONCE, HOST, () => undefined)).toMatchObject({ id: "dev-1", member: false });
});

test("the account's post-quantum root is remembered as it was first shown, and deleting stored data takes the root's word", async () => {
  const pq = () => { const b = { v: 1 as const, acct: root.pk, pk: pqSigner(newPqSeed()).pk }; return { ...b, sig: root.sign(pqRootText(b)) }; }, first = pq();
  expect(notePqRoot(root.pk, { ...first, sig: other.sign(pqRootText(first)) })).toBe(false);
  expect(pqRootOf(root.pk)).toBeNull();
  expect((await call("/api/account/key/pq", { record: first })).status).toBe(200);
  expect((await call("/api/account/key/pq", { record: first })).status).toBe(200);
  expect((await call("/api/account/key/pq", { record: pq() })).status).toBe(409);
  expect((await call("/api/account/key")).data.pq).toEqual({ record: first });
  expect(noteRevocations(root.pk, list(9, [browser.pk, laptop.pk]))).toBe(false); // from now on both signatures
  expect((await call("/api/account/key/forget", { sig: other.sign(forgetText(config.origin, root.pk)) })).status).toBe(403);
  expect((await call("/api/account/key/forget", { sig: root.sign(forgetText("https://evil.example", root.pk)) })).status).toBe(403);
  expect((await call("/api/account/key/forget", { sig: root.sign(forgetText(config.origin, root.pk)) })).status).toBe(200);
});

test("a recovery copy on its way waits for a while, works once, and one per device", async () => {
  const { isOffer, offer, take } = await import("./recovery.ts"), id = (c: string) => c.repeat(64), sealed = "A".repeat(80);
  expect(isOffer(id("a"), sealed)).toBe(true);
  for (const [i, x] of [["zz", sealed], [id("a"), "not base64!".repeat(9)], [id("a"), "A".repeat(MAX_SEALED + 4)], [id("a"), 5]]) expect(isOffer(i, x)).toBe(false);
  expect(offer("d1", id("a"), sealed)).toBe(true);
  expect(offer("d2", id("a"), sealed)).toBe(false); // a name that is taken
  expect(offer("d1", id("b"), sealed)).toBe(true);
  expect(take(id("a"))).toBeNull(); // replaced
  expect(take(id("b"))).toBe(sealed); expect(take(id("b"))).toBeNull();
  expect(offer("d1", id("c"), sealed)).toBe(true);
  expect(take(id("c"), Date.now() + 11 * 60_000)).toBeNull();
});
