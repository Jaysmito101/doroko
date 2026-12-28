import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadIdentity } from "../daemon/identity.ts";
import { clientProofText, credText, revocationsText } from "../shared/account.ts";
import type { PqOffer } from "../shared/pqc.ts";
import { prepareIdentity } from "../web/accountkey.ts";
import { deviceText, signedRequest, identityText } from "../shared/identity.ts";
import { newDeviceCode, recoverPurpose, recoveryText, sealHandover } from "../shared/recovery.ts";
import { ed25519 } from "@noble/curves/ed25519.js";

const sign = async (key: CryptoKey, text: string) =>
  Buffer.from(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(text))).toString("hex");

export async function testIdentity(origin: string) {
  const { client, cred, setup, code } = await prepareIdentity("demo");
  const { root, copy: { wrapped, inbox } } = setup;
  const rootPk = cred.acct;
  const post = (action: string, body: unknown) => fetch(origin + "/api/identity/" + action, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  async function login(create = false) {
    const { nonce } = await (await post("challenge", {})).json();
    const sig = await sign(client.priv, identityText(origin, nonce, rootPk, cred.pk));
    const body = { rootPk, nonce, cred, sig, ...(create ? { create: true } : {}) };
    const response = await post("finish", body);
    if (!response.ok) throw new Error(await response.text());
    if (response.headers.has("set-cookie")) throw new Error("Unexpected cookie");
    const signer = { root: rootPk, pk: cred.pk, cred, sign: (text: string) => sign(client.priv, text) };
    const request = (url: string, init?: RequestInit) => signedRequest(new Request(url, init), signer);
    const signedFetch = async (url: string, init?: RequestInit) => fetch(await request(url, init));
    return { signer, signedFetch, request, code, replay: () => post("finish", body) };
  }
  const proof = async (dev: string, offer: PqOffer) => ({ cred, sig: await sign(client.priv, clientProofText(dev, "rpc", offer)) });
  // Authorize an enrolled test device with this test account before starting its daemon.
  const pinDevice = async (dir: string, label = "test") => {
    const dev = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).deviceId;
    const pk = loadIdentity(dir).publicHex;
    const body = { v: 1 as const, acct: rootPk, kind: "device" as const, pk, dev, label, iat: Date.now() };
    const cred = { ...body, sig: await sign(root, credText(body)) };
    writeFileSync(join(dir, "account.json"), JSON.stringify({ v: 1, acct: rootPk, cred }), { mode: 0o600 });
    return cred;
  };
  /** What `doroko account recover` prints, for this test account without a post-quantum root (its test devices have none): enter it with `code`. */
  const deviceCode = async () => {
    const body = { v: 1 as const, acct: rootPk, iat: Date.now(), wrapped, inbox }, copy = { ...body, sig: await sign(root, recoveryText(body)) };
    const secret = ed25519.utils.randomSecretKey(), pk = Buffer.from(ed25519.getPublicKey(secret)).toString("hex"), dev = "recovery-test", c = { v: 1 as const, acct: rootPk, kind: "device" as const, pk, dev, label: "recovery", iat: Date.now() };
    const once = newDeviceCode(), { id, sealed } = await sealHandover(once, { copy });
    const { nonce } = await (await fetch(origin + "/api/device/challenge")).json() as { nonce: string };
    const sig = Buffer.from(ed25519.sign(new TextEncoder().encode(deviceText(recoverPurpose(id, sealed), origin, nonce, dev, pk)), secret)).toString("hex");
    const r = await fetch(origin + "/api/device/recovery", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, sealed, nonce, device: { id: dev, idpk: pk, origin, sig, cred: { ...c, sig: await sign(root, credText(c)) } } }) });
    if (!r.ok) throw new Error(await r.text());
    return once;
  };
  // Take keys out of the account, as removing a device or a browser does.
  const removed: string[] = [];
  let seq = 0;
  const revoked = async (...pks: string[]) => {
    removed.push(...pks);
    const body = { v: 1 as const, acct: rootPk, seq: ++seq, revoked: [...removed] };
    return { ...body, sig: await sign(root, revocationsText(body)) };
  };
  return { ...await login(true), login, proof, pinDevice, deviceCode, revoked };
}
