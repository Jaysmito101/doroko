import { beforeEach, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createHash } from "node:crypto";
import { initiateKeyExchange } from "../shared/pqc.ts";
import { acceptKeyExchange } from "../shared/pqc.ts";
import { handshakeText } from "../shared/dashauth.ts";
import { fingerprint } from "../shared/fingerprint.ts";

// a tiny stand-in for the browser's storage
const mem = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
const { authenticate, checkDevice, fingerprintOf, forgetDeviceKey, rememberedKey } = await import("./devicekeys.ts");

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const device = () => { const sk = ed25519.utils.randomSecretKey(); return { sk, idpk: hex(ed25519.getPublicKey(sk)) }; };
async function handshake(dev: { sk: Uint8Array; idpk: string }, deviceId = "devA", kind: "terminal" | "rpc" = "terminal", scope = "s".repeat(24)) {
  const kx = initiateKeyExchange();
  const { answer } = await acceptKeyExchange(kx.offer);
  const sig = hex(ed25519.sign(new TextEncoder().encode(handshakeText(kind, deviceId, scope, kx.offer, answer)), dev.sk));
  return { offer: kx.offer, answer, auth: { idpk: dev.idpk, sig }, deviceId, kind, scope };
}
const yes = () => true, no = () => false;
beforeEach(() => mem.clear());

test("the fingerprint shown in the browser is exactly the one `doroko fingerprint` prints", async () => {
  const d = device();
  expect(await fingerprintOf(d.idpk)).toBe(fingerprint(d.idpk));
  expect(await fingerprintOf(d.idpk)).toMatch(/^([0-9A-F]{4} ){9}[0-9A-F]{4}$/);
});

test("first contact asks for the fingerprint to be compared and remembers the key only on a yes", async () => {
  const d = device(), h = await handshake(d);
  let shown = "";
  const refused = await authenticate({ ...h, deviceName: "work001", confirm: (t) => { shown = t; return false; } });
  expect(refused.ok).toBe(false);
  expect(shown).toContain(fingerprint(d.idpk)); expect(shown).toContain("doroko fingerprint"); expect(shown).toContain("work001");
  expect(rememberedKey("devA")).toBeUndefined();                          // nothing remembered after a refusal
  expect(await authenticate({ ...h, deviceName: "work001", confirm: yes })).toEqual({ ok: true, verified: true });
  expect(rememberedKey("devA")).toBe(d.idpk);
  let asked = false;                                                       // the next session needs no question
  expect(await authenticate({ ...await handshake(d), deviceName: "work001", confirm: () => { asked = true; return true; } })).toEqual({ ok: true, verified: true });
  expect(asked).toBe(false);
});

test("a server in the middle is caught: a signature that is not valid for THIS handshake, device, kind or session is refused", async () => {
  const d = device(), h = await handshake(d);
  await authenticate({ ...h, deviceName: "work001", confirm: yes });
  const mitm = device();                                                   // the server makes its own key and signs its own exchange
  const forged = await handshake(mitm);
  const r1 = await checkDevice({ ...forged });
  expect(r1).toMatchObject({ ok: false, reason: "changed" });              // a valid signature, but not by the key remembered for this device
  const other = await handshake(d), tampered = { ...other, answer: { ...other.answer, mlkemCt: h.answer.mlkemCt } };
  expect(await checkDevice(tampered)).toMatchObject({ ok: false, reason: "bad-signature" });   // an answer swapped after it was signed
  expect(await checkDevice({ ...h, deviceId: "devB" })).toMatchObject({ ok: false, reason: "bad-signature" });  // signed for another device
  expect(await checkDevice({ ...h, kind: "rpc" })).toMatchObject({ ok: false, reason: "bad-signature" });       // signed for another kind of session
  expect(await checkDevice({ ...h, scope: "x".repeat(24) })).toMatchObject({ ok: false, reason: "bad-signature" }); // signed for another session
  expect(await checkDevice({ ...h, offer: initiateKeyExchange().offer })).toMatchObject({ ok: false, reason: "bad-signature" }); // replayed onto a different offer
});

test("a changed key is refused until it is forgotten on purpose; stripping the signature from a device that always signs is refused", async () => {
  const d = device(), h = await handshake(d);
  await authenticate({ ...h, deviceName: "work001", confirm: yes });
  const reinstalled = device();
  const r = await authenticate({ ...await handshake(reinstalled), deviceName: "work001", confirm: yes });
  expect(r).toMatchObject({ ok: false, changed: true });
  forgetDeviceKey("devA");
  expect(await authenticate({ ...await handshake(reinstalled), deviceName: "work001", confirm: yes })).toEqual({ ok: true, verified: true });
  const stripped = { ...await handshake(reinstalled), auth: undefined };
  expect(await authenticate({ ...stripped, deviceName: "work001", confirm: yes })).toMatchObject({ ok: false });   // a downgrade attack
});

test("an older device that never signs still works with a warning, but never where a signature is required", async () => {
  const d = device(), h = { ...await handshake(d), auth: undefined };
  expect(await authenticate({ ...h, deviceName: "old", confirm: no })).toEqual({ ok: true, verified: false });
  expect(await authenticate({ ...h, deviceName: "old", requireSigned: true, confirm: yes })).toMatchObject({ ok: false });
  for (const junk of [null, 5, {}, { idpk: "zz", sig: "zz" }, { idpk: "a".repeat(64), sig: "b".repeat(10) }]) expect(await checkDevice({ ...await handshake(d), auth: junk as any, requireSigned: true })).toMatchObject({ ok: false });
  void createHash;
});
