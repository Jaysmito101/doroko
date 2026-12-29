import { expect, test } from "bun:test";
import { newDeviceCode } from "./recovery.ts";
import { isSetupDevice, setupKeys, siteUrl, validSetupCode } from "./setup.ts";

test("a setup code gives both sides the same secret and pairing code, however it is typed", async () => {
  const code = newDeviceCode(true), a = await setupKeys(code);
  expect(a.meet).toMatch(/^[0-9a-f]{64}$/); expect(a.pairing).toMatch(/^\d{6}$/);
  expect(await setupKeys(` ${code.toLowerCase().replaceAll("-", " ")} `)).toEqual(a);
  expect((await setupKeys(newDeviceCode(true))).meet).not.toBe(a.meet);
});
test("a short or mistyped code is refused before anything is asked", async () => {
  const code = newDeviceCode(true);
  for (const bad of ["", "123456", newDeviceCode(false), code.slice(0, -1)]) { expect(validSetupCode(bad)).toBe(false); await expect(setupKeys(bad)).rejects.toThrow("5 groups"); }
});
test("only plain web addresses are taken, unencrypted ones only on this machine", () => {
  expect(siteUrl("https://me.github.io/doroko/")).toBe("https://me.github.io/doroko");
  expect(siteUrl("http://localhost:8080/")).toBe("http://localhost:8080");
  for (const bad of ["http://example.com", "ftp://x.dev", "javascript:alert(1)", "https://a:b@x.dev", "https://x.dev/?q=1", "https://x.dev/#a", "nonsense", 5, null, "https://x.dev/" + "a".repeat(400)]) expect(siteUrl(bad)).toBeUndefined();
});
test("what a device says of itself is checked", () => {
  expect(isSetupDevice({ id: "abcdefgh12345678", name: "Desk" })).toBe(true);
  for (const bad of [null, {}, { id: "short", name: "x" }, { id: "abcdefgh12345678", name: "" }, { id: "../../etc/passwd", name: "x" }, { id: "abcdefgh12345678", name: "x".repeat(65) }]) expect(isSetupDevice(bad)).toBe(false);
});
