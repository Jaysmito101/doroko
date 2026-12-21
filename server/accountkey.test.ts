import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText, revocationsText } from "../shared/account.ts";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-acctkey-"));
const { db } = await import("./db.ts");
const { handleAccountKey } = await import("./accountkey.ts");
const s = { userId: "77", principalId: "h" };
const call = async (path: string, body?: unknown) => {
  const r = await handleAccountKey(new Request("http://x" + path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), s, path);
  return { status: r!.status, data: await r!.json() as any };
};
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const key = () => { const sk = ed25519.utils.randomSecretKey(); return { pk: hex(ed25519.getPublicKey(sk)), sign: (t: string) => hex(ed25519.sign(new TextEncoder().encode(t), sk)) }; };
const root = key(), other = key(), browser = key();
const wrapped = { salt: "c2FsdA==", iv: "aXZpdml2aXZpdml2", ct: "Y3Q=" };

test("the server stores only what the root signed", async () => {
  expect((await call("/api/account/key")).data.rootPk).toBeNull();

  db.query("INSERT INTO account_keys(user_id, root_pk, wrapped, created_at) VALUES(77,?,?,1)").run(root.pk, JSON.stringify(wrapped));
  const body = { v: 1 as const, acct: root.pk, kind: "client" as const, pk: browser.pk, label: "Chrome", iat: 1 };
  expect((await call("/api/account/key/creds", { cred: { ...body, sig: other.sign(credText(body)) } })).status).toBe(400);
  expect((await call("/api/account/key/creds", { cred: { ...body, sig: root.sign(credText(body)) } })).status).toBe(200);
  const got = (await call("/api/account/key")).data;
  expect(got.rootPk).toBe(root.pk); expect(got.wrapped).toEqual(wrapped); expect(got.creds).toHaveLength(1);

  const { authorized } = await import("./auth.ts");
  expect(authorized(root.pk, browser.pk)?.userId).toBe("77");
  const device = { ...body, kind: "device" as const, dev: "test-device", pk: other.pk };
  expect((await call("/api/account/key/creds", { cred: { ...device, sig: root.sign(credText(device)) } })).status).toBe(200);
  expect(authorized(root.pk, device.pk)).toBeNull();

  const rv = (seq: number) => { const b = { v: 1 as const, acct: root.pk, seq, revoked: [browser.pk] }; return { ...b, sig: root.sign(revocationsText(b)) }; };
  expect((await call("/api/account/key/revocations", { revoked: rv(1) })).status).toBe(200);
  expect(authorized(root.pk, browser.pk)).toBeNull();
  expect((await call("/api/account/key/revocations", { revoked: rv(1) })).status).toBe(409); // only newer lists
  expect((await call("/api/account/key/creds", { cred: { ...body, sig: root.sign(credText(body)) } })).status).toBe(400); // revoked stays revoked

});
