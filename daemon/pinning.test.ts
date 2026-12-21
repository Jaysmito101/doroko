// Named to sort after agents.test.ts, which must be the first file to import the daemon (see the note in chatthreads.test.ts).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { accountCode, clientProofText, credText, pairingCode, revocationsText, type AccountCred } from "../shared/account.ts";
import { initiateKeyExchange } from "../shared/pqc.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-acct-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp; process.env.XDG_CONFIG_HOME = tmp; process.env.HOME = tmp; process.env.USERPROFILE = tmp;
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v; }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});
const { configDir } = await import("./paths.ts");
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "config.json"), JSON.stringify({ server: "http://localhost:1", deviceId: "devA", secret: "x".repeat(40) }));
const account = await import("./account.ts");
const { identity } = await import("./peerruntime.ts");
const { handleRpc } = await import("./rpc.ts");
const log = { info() {}, warn() {}, error() {} } as any;

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const key = () => { const sk = ed25519.utils.randomSecretKey(); return { pk: hex(ed25519.getPublicKey(sk)), sign: (t: string) => hex(ed25519.sign(new TextEncoder().encode(t), sk)) }; };
const root = key(), otherRoot = key(), browser = key(), stranger = key();
const cred = (r: ReturnType<typeof key>, kind: "client" | "device", pk: string, dev?: string): AccountCred => {
  const body = { v: 1 as const, acct: r.pk, kind, pk, ...(dev ? { dev } : {}), label: "x", iat: Date.now() };
  return { ...body, sig: r.sign(credText(body)) };
};

test("an unauthorized device only gets authorized; once pinned, only its account's trusted browsers, and revoked ones no more", async () => {
  const kx = initiateKeyExchange();
  // not authorized yet: only the request session, and on it only what authorizing needs
  expect(() => account.requireClient(undefined, "rpc", kx.offer, true)).not.toThrow();
  expect(() => account.requireClient(undefined, "terminal", kx.offer)).toThrow(/not authorized/);
  expect(((await handleRpc(log, "fs.read", { ws: "w1", path: "a" }, "rtc")) as any).error).toMatch(/not authorized/);
  expect(((await handleRpc(log, "chat.send", { ws: "w1", agent: "codex", prompt: "x" })) as any).error).toMatch(/not authorized/);
  expect(((await handleRpc(log, "account.status", {}, "rtc")) as any).ok).toBe(true);

  expect(() => account.pin(cred(root, "device", identity().publicHex, "devB"))).toThrow(/another device/);
  expect(() => account.pin(cred(root, "device", stranger.pk, "devA"))).toThrow(/another device/);
  const ownCredential = cred(root, "device", identity().publicHex, "devA");
  expect(() => account.pin(ownCredential)).toThrow(/account trust/);
  account.trust(accountCode(otherRoot.pk));
  expect(() => account.pin(ownCredential)).toThrow(/account trust/);
  expect(account.trust(accountCode(root.pk)).pairing).toBe(pairingCode(root.pk, "devA", identity().publicHex));
  expect(account.requireClient(undefined, "rpc", kx.offer, true)).toBe(false);
  account.pin(ownCredential);
  expect(await handleRpc(log, "ws.list", {}, "rtc", true)).toMatchObject({ ok: false });
  expect(account.pinned()).toBe(root.pk);
  expect(() => account.pin(cred(otherRoot, "device", identity().publicHex, "devA"))).toThrow(/another account/); // the server cannot re-pin it

  const proof = (c: AccountCred, signer: ReturnType<typeof key>) => ({ cred: c, sig: signer.sign(clientProofText("devA", "rpc", kx.offer)) });
  const mine = cred(root, "client", browser.pk);
  expect(() => account.requireClient(undefined, "rpc", kx.offer)).toThrow(/trusted/);
  expect(() => account.requireClient(proof(mine, browser), "rpc", kx.offer)).not.toThrow();
  expect(() => account.requireClient(proof(mine, browser), "terminal", kx.offer)).toThrow(); // bound to the session kind
  expect(() => account.requireClient(proof(cred(otherRoot, "client", stranger.pk), stranger), "rpc", kx.offer)).toThrow(); // another account

  // the dashboard handshake itself refuses without a proof
  const open = await handleRpc(log, "e2e.open", kx.offer);
  expect(open.ok).toBe(false);
  expect((await handleRpc(log, "e2e.open", { ...kx.offer, client: proof(mine, browser) })).ok).toBe(true);

  // the server on its own can no longer read files etc., but can still run its queue features
  expect((await handleRpc(log, "fs.read", { ws: "w1", path: "a" })) as any).toMatchObject({ ok: false, error: expect.stringMatching(/trusted browsers/) });
  expect(((await handleRpc(log, "account.pin", { cred: mine })) as any).ok).toBe(false); // account changes only over a dashboard's direct channel

  const body = { v: 1 as const, acct: root.pk, seq: 1, revoked: [browser.pk] };
  account.revoke({ ...body, sig: root.sign(revocationsText(body)) });
  expect(() => account.requireClient(proof(mine, browser), "rpc", kx.offer)).toThrow();
  const older = { v: 1 as const, acct: root.pk, seq: 0, revoked: [] };
  expect(account.revoke({ ...older, sig: root.sign(revocationsText(older)) }).seq).toBe(1); // an older list never undoes a newer one

  account.reset();
  expect(account.pinned()).toBeNull();
  expect(account.expected()).toBeNull();
});
