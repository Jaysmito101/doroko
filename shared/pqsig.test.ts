import { expect, test } from "bun:test";
import { isPqPublic, isPqSignature, newPqSeed, pqSigner, verifyPq } from "./pqsig.ts";

test("a post-quantum signature counts for its own key and text only", () => {
  const seed = newPqSeed(), a = pqSigner(seed), b = pqSigner(newPqSeed()), sig = a.sign("hello");
  expect(isPqPublic(a.pk)).toBe(true); expect(isPqSignature(sig)).toBe(true);
  expect(pqSigner(seed).pk).toBe(a.pk);
  expect(verifyPq(a.pk, "hello", sig)).toBe(true);
  expect(verifyPq(a.pk, new TextEncoder().encode("hello"), sig)).toBe(true);
  expect(verifyPq(a.pk, "hellp", sig)).toBe(false);
  expect(verifyPq(b.pk, "hello", sig)).toBe(false);
  expect(verifyPq(a.pk, "hello", (sig[0] === "A" ? "B" : "A") + sig.slice(1))).toBe(false);
  for (const junk of [undefined, null, "", "x", {}]) { expect(verifyPq(a.pk, "hello", junk)).toBe(false); expect(verifyPq(junk, "hello", sig)).toBe(false); }
});
