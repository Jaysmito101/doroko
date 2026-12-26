import { expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { clientAllowed, clientProofText, credText, credValid, revocationsText, revocationsValid, type AccountCred, type Revocations } from "./account.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const key = () => { const sk = ed25519.utils.randomSecretKey(); return { sk, pk: hex(ed25519.getPublicKey(sk)), sign: (t: string) => hex(ed25519.sign(new TextEncoder().encode(t), sk)) }; };
const root = key(), other = key(), client = key(), device = key();
const cred = (r: ReturnType<typeof key>, kind: "client" | "device", pk: string, dev?: string): AccountCred => {
  const body = { v: 1 as const, acct: r.pk, kind, pk, ...(dev ? { dev } : {}), label: "laptop", iat: 1_700_000_000_000 };
  return { ...body, sig: r.sign(credText(body)) };
};
const offer = { mlkemPk: "a".repeat(20), x25519Pk: "b".repeat(20), nonce: "c".repeat(20) };

test("a credential counts only under its own root, for its kind, and unaltered", () => {
  const c = cred(root, "client", client.pk);
  expect(credValid(c, root.pk, "client", null, null)).toBe(true);
  expect(credValid(c, other.pk, "client", null, null)).toBe(false); // another account
  expect(credValid(c, root.pk, "device", null, null)).toBe(false);
  expect(credValid({ ...c, label: "changed" }, root.pk, "client", null, null)).toBe(false);
  expect(credValid(cred(other, "client", client.pk), root.pk, "client", null, null)).toBe(false); // signed by someone else's root
  expect(credValid(cred(root, "device", device.pk, "dev1"), root.pk, "device", null, null)).toBe(true);
});

test("a device accepts a session only from its own account's client, signed over that session's key offer", () => {
  const c = cred(root, "client", client.pk);
  const text = clientProofText("dev1", "rpc", offer);
  expect(clientAllowed({ cred: c, sig: client.sign(text) }, root.pk, null, text, null)).toBe(true);
  expect(clientAllowed({ cred: c, sig: client.sign(text) }, other.pk, null, text, null)).toBe(false); // cross-account: impossible
  expect(clientAllowed({ cred: c, sig: client.sign(clientProofText("dev2", "rpc", offer)) }, root.pk, null, text, null)).toBe(false); // for another device
  expect(clientAllowed({ cred: c, sig: other.sign(text) }, root.pk, null, text, null)).toBe(false); // someone holding only the credential
  expect(clientAllowed({ cred: cred(other, "client", other.pk), sig: other.sign(text) }, root.pk, null, text, null)).toBe(false);
  expect(clientAllowed(undefined, root.pk, null, text, null)).toBe(false);
});

test("revoked credentials stop counting; revocation lists must be signed by the root", () => {
  const c = cred(root, "client", client.pk);
  const body = { v: 1 as const, acct: root.pk, seq: 1, revoked: [client.pk] };
  const r: Revocations = { ...body, sig: root.sign(revocationsText(body)) };
  expect(revocationsValid(r, root.pk, null)).toBe(true);
  expect(revocationsValid({ ...r, seq: 2 }, root.pk, null)).toBe(false);
  expect(revocationsValid({ ...body, sig: other.sign(revocationsText(body)) }, root.pk, null)).toBe(false);
  const text = clientProofText("dev1", "rpc", offer);
  expect(clientAllowed({ cred: c, sig: client.sign(text) }, root.pk, r, text, null)).toBe(false);
});
