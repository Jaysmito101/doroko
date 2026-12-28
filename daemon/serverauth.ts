import { deviceText, updatePurpose, type DeviceProof } from "../shared/identity.ts";
import type { AccountCred } from "../shared/account.ts";
import type { Config } from "./config.ts";
import type { Identity } from "./identity.ts";

/** How this device signs in to the server: its key over the server's challenge, and the credential its account signed (shared/identity.ts). */
export function deviceProof(cfg: Pick<Config, "server" | "deviceId">, purpose: string, nonce: string, identity: Identity, cred?: AccountCred): DeviceProof {
  const origin = new URL(cfg.server).origin, idpk = identity.publicHex;
  return { id: cfg.deviceId, idpk, origin, sig: identity.sign(new TextEncoder().encode(deviceText(purpose, origin, nonce, cfg.deviceId, idpk))), ...(cred ? { cred } : {}) };
}
/** Something for this device to sign, outside its connection. */
export async function challenge(server: string): Promise<string> {
  const r = await fetch(`${server}/api/device/challenge`, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  const nonce = r.ok ? (await r.json() as { nonce?: unknown }).nonce : undefined;
  if (typeof nonce !== "string" || !/^[\w-]{43}$/.test(nonce)) throw new Error(r.status === 404 ? "the server is older than this Doroko: update the server first" : `the server gave no challenge (${r.status})`);
  return nonce;
}
/** The body of a `doroko update` request: signed anew each time it asks. */
export async function updateRequest(cfg: Config, identity: Identity, cred: AccountCred, cliRequest: string, release: string) {
  const nonce = await challenge(cfg.server);
  return { cliRequest, release, nonce, device: deviceProof(cfg, updatePurpose(cliRequest, release), nonce, identity, cred) };
}
