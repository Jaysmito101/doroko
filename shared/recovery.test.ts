import { expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { pqRootText } from "./account.ts";
import { newPqSeed, pqSigner } from "./pqsig.ts";
import { cleanRecovery, handoverKeys, isRecoveryCopy, newDeviceCode, newerRecovery, openHandover, parseRecoveryFile, recoveryFile, recoveryText, recoveryValid, sealHandover, validDeviceCode, type RecoveryCopy } from "./recovery.ts";

const sk = ed25519.utils.randomSecretKey(), acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
const sign = (t: string) => Buffer.from(ed25519.sign(new TextEncoder().encode(t), sk)).toString("hex");
const w = (c: string) => ({ salt: "c2FsdA==", iv: "aXZpdml2aXZpdml2", ct: btoa(c) });
const pq = pqSigner(newPqSeed()), record = { v: 1 as const, acct, pk: pq.pk, sig: sign(pqRootText({ acct, pk: pq.pk })) };
function copy(iat: number, quantum = false, ct = "root"): RecoveryCopy {
  const b = { v: 1 as const, acct, iat, wrapped: w(ct), ...(quantum ? { pq: { record, wrapped: w("seed") } } : {}) };
  return { ...b, sig: sign(recoveryText(b)), ...(quantum ? { pqsig: pq.sign(recoveryText(b)) } : {}) };
}

test("only a copy the account signed counts, in every part", () => {
  const c = copy(5), q = copy(5, true);
  expect(recoveryValid(c, acct, null)).toBe(true); expect(recoveryValid(q, acct, null)).toBe(true); expect(recoveryValid(q, acct, pq.pk)).toBe(true);
  expect(recoveryValid(c, acct, pq.pk)).toBe(false); // it would not bring the post-quantum root back
  expect(recoveryValid({ ...q, pqsig: undefined }, acct, pq.pk)).toBe(false);
  expect(recoveryValid(c, "a".repeat(64), null)).toBe(false);
  for (const bad of [{ ...c, iat: 6 }, { ...c, wrapped: w("other") }, { ...q, pq: { record, wrapped: w("other") } }, { ...q, pq: undefined }]) expect(recoveryValid(bad, acct, null)).toBe(false);
  expect(isRecoveryCopy({ ...c, wrapped: { ...c.wrapped, ct: "A".repeat(5000) } })).toBe(false);
  expect(cleanRecovery({ ...c, extra: 1 } as RecoveryCopy)).toEqual(c);
});

test("the newest copy is kept, and one with the post-quantum root before any without", () => {
  const a = copy(5), b = copy(6), q = copy(1, true);
  expect(newerRecovery(a, b)).toBe(b); expect(newerRecovery(b, a)).toBe(b); expect(newerRecovery(undefined, a)).toBe(a); expect(newerRecovery(a, undefined)).toBe(a);
  expect(newerRecovery(b, q)).toBe(q); expect(newerRecovery(q, b)).toBe(q);
});

test("a recovery file is read back only undamaged", () => {
  const c = copy(5, true), text = recoveryFile(c);
  expect(parseRecoveryFile(text)).toEqual(c);
  for (const bad of ["", "{}", text.slice(0, -9), text.replace('"iat": 5', '"iat": 7')]) expect(() => parseRecoveryFile(bad)).toThrow(/recovery file/);
});

test("what a device hands over opens only with its one-time code", async () => {
  const code = newDeviceCode(), other = newDeviceCode(), h = { copy: copy(5, true), ice: [{ urls: "turn:turn.example.com:3478", username: "u", credential: "p" }] };
  expect(code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/); expect(validDeviceCode(code)).toBe(true); expect(validDeviceCode(code.slice(1))).toBe(false);
  const { id, sealed } = await sealHandover(code, h);
  expect(await handoverKeys(code.toLowerCase().replaceAll("-", ""))).toEqual({ id, meet: undefined });
  const long = newDeviceCode(true); // for public relays: 100 bits, and a secret to meet with
  expect(long).toMatch(/^([A-Z2-9]{4}-){4}[A-Z2-9]{4}$/);
  expect(validDeviceCode(long)).toBe(true);
  expect(validDeviceCode(long.slice(0, 19))).toBe(false);
  expect((await handoverKeys(long)).meet).toMatch(/^[0-9a-f]{64}$/);
  expect(await openHandover(code, sealed)).toEqual(h);
  await expect(openHandover(other, sealed)).rejects.toThrow(/could not be read/);
  expect(sealed.length).toBeLessThan(60_000);
});
