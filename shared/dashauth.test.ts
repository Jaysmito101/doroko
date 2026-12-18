import { expect, test } from "bun:test";
import { isDeviceAuth } from "./dashauth.ts";
import { parseDashEvent, parseDeviceMsg } from "./protocol.ts";
import { acceptKeyExchange, initiateKeyExchange } from "./pqc.ts";

test("the device's signature travels with the ready message, and anything malformed is dropped (never trusted)", async () => {
  const kx = initiateKeyExchange(), { answer } = await acceptKeyExchange(kx.offer);
  const auth = { idpk: "ab".repeat(32), sig: "cd".repeat(64) };
  const ready = { t: "terminal", session: "a".repeat(24), event: "ready", shell: "bash", e2e: answer, auth };
  expect(parseDeviceMsg(JSON.stringify(ready))).toMatchObject({ event: "ready", auth });
  expect(parseDashEvent(JSON.stringify(ready))).toMatchObject({ event: "ready", auth });
  for (const bad of [{ idpk: "zz", sig: "cd".repeat(64) }, { idpk: "ab".repeat(32), sig: "cd" }, "x", 5, null, { idpk: "ab".repeat(32) }]) {
    expect((parseDeviceMsg(JSON.stringify({ ...ready, auth: bad })) as any).auth).toBeUndefined();
    expect((parseDashEvent(JSON.stringify({ ...ready, auth: bad })) as any).auth).toBeUndefined();
  }
  expect(isDeviceAuth(auth)).toBe(true); expect(isDeviceAuth({})).toBe(false);
});
