import { expect, test } from "bun:test";
import { pairingLink, scannedPairRoot } from "./pairlink.ts";

const origin = "https://doroko.example:8443";
const root = "ab01".repeat(16);

test("a scanned pairing link supplies the same account as the copied link", () => {
  const link = pairingLink(origin, root);
  expect(link).toBe(origin + "/#pair=" + root);
  expect(scannedPairRoot(link, origin)).toBe(root);
});

test("QR input must be a complete pairing link for this site", () => {
  const link = pairingLink(origin, root);
  for (const text of [
    root, "123456", "javascript:alert(1)", "https://elsewhere.example/#pair=" + root,
    link.replace("https:", "http:"), link.replace(":8443", ""), link.replace("/#", "/other#"),
    link.slice(0, -1), link + "f", link + "&pair=" + root, link.replace(root, "z".repeat(64)),
  ]) expect(scannedPairRoot(text, origin)).toBeUndefined();
});
