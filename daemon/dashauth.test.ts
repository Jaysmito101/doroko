import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "doroko-da-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
const { configDir } = await import("./paths.ts");
const { authFor } = await import("./dashauth.ts");
const { openSession } = await import("./e2e.ts");
const { verifySignature } = await import("./identity.ts");
const { handshakeText } = await import("../shared/dashauth.ts");
const { acceptKeyExchange, initiateKeyExchange } = await import("../shared/pqc.ts");
afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; } rmSync(tmp, { recursive: true, force: true }); });
const te = (s: string) => new TextEncoder().encode(s);

test("without an enrolled identity the handshake still works, unsigned (the tab decides what that means)", async () => {
  const kx = initiateKeyExchange(), { answer } = await acceptKeyExchange(kx.offer);
  expect(authFor("terminal", "s".repeat(24), kx.offer, answer)).toBeUndefined();
});

test("a device signs the handshake for exactly this device, kind, session and exchange", async () => {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), "config.json"), JSON.stringify({ server: "http://localhost:1", deviceId: "devXYZ", secret: "x".repeat(40) }));
  const kx = initiateKeyExchange(), { answer } = await acceptKeyExchange(kx.offer);
  const auth = authFor("terminal", "s".repeat(24), kx.offer, answer)!;
  expect(auth.idpk).toMatch(/^[0-9a-f]{64}$/); expect(auth.sig).toMatch(/^[0-9a-f]{128}$/);
  expect(verifySignature(auth.idpk, te(handshakeText("terminal", "devXYZ", "s".repeat(24), kx.offer, answer)), auth.sig)).toBe(true);
  for (const [kind, id, scope] of [["rpc", "devXYZ", "s".repeat(24)], ["terminal", "devOther", "s".repeat(24)], ["terminal", "devXYZ", "t".repeat(24)]] as const)
    expect(verifySignature(auth.idpk, te(handshakeText(kind, id, scope, kx.offer, answer)), auth.sig)).toBe(false);
  const other = await acceptKeyExchange(kx.offer);
  expect(verifySignature(auth.idpk, te(handshakeText("terminal", "devXYZ", "s".repeat(24), kx.offer, other.answer)), auth.sig)).toBe(false);
  expect(authFor("terminal", "s".repeat(24), kx.offer, answer)!.idpk).toBe(auth.idpk);   // the same device key every time
});

test("the encrypted dashboard rpc session is signed too, and its answer still completes the exchange", async () => {
  const kx = initiateKeyExchange();
  const ans = await openSession(kx.offer);
  expect(ans.auth).toBeDefined();
  expect(verifySignature(ans.auth!.idpk, te(handshakeText("rpc", "devXYZ", ans.sid, kx.offer, ans)), ans.auth!.sig)).toBe(true);
  await expect(kx.finish(ans)).resolves.toBeDefined();                                      // the extra field does not disturb the key exchange
});
