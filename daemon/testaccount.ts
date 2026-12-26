import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { accountCode, clientProofText, credText, type AccountCred, type ClientProof } from "../shared/account.ts";
import type { PqOffer } from "../shared/pqc.ts";

/**
 * For tests: make this (temporary) device one of an account's authorized devices, the way a trusted browser does, and sign session proofs
 * as that account's browser would. Call it after pointing the config folder at a temporary directory.
 */
export async function authorizeTestDevice(deviceId = "devTest"): Promise<{ proof(scope: string, offer: Pick<PqOffer, "mlkemPk" | "x25519Pk" | "nonce">): ClientProof }> {
  const { configDir } = await import("./paths.ts");
  mkdirSync(configDir(), { recursive: true });
  const cfg = join(configDir(), "config.json");
  if (!existsSync(cfg)) writeFileSync(cfg, JSON.stringify({ server: "http://localhost:1", deviceId, secret: "x".repeat(40) }));
  const { loadConfig } = await import("./config.ts");
  const dev = loadConfig().deviceId;
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  const key = () => { const sk = ed25519.utils.randomSecretKey(); return { pk: hex(ed25519.getPublicKey(sk)), sign: (t: string) => hex(ed25519.sign(new TextEncoder().encode(t), sk)) }; };
  const root = key(), browser = key();
  const signed = (body: Omit<AccountCred, "sig">): AccountCred => ({ ...body, sig: root.sign(credText(body)) });
  const { identity } = await import("./peerruntime.ts");
  const account = await import("./account.ts");
  account.trust(accountCode(root.pk, null));
  account.pin(signed({ v: 1, acct: root.pk, kind: "device", pk: identity().publicHex, dev, label: "test device", iat: Date.now() }));
  const client = signed({ v: 1, acct: root.pk, kind: "client", pk: browser.pk, label: "test browser", iat: Date.now() });
  return { proof: (scope, offer) => ({ cred: client, sig: browser.sign(clientProofText(dev, scope, offer)) }) };
}
