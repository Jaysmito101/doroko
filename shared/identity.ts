import { isAccountCred, type AccountCred, type Revocations } from "./account.ts";
export const identityText = (origin: string, nonce: string, root: string, pk: string) =>
  JSON.stringify(["doroko-session-v1", origin, nonce, root, pk]);
export const creationText = (origin: string, nonce: string, locator: string, wrapped: unknown, inbox: unknown) =>
  JSON.stringify(["doroko-create-v1", origin, nonce, locator, wrapped, inbox, null]);

/** `cred` and `revoked`: what the server goes by, and what it cannot know after a restart. */
export type BrowserSigner = { cred?: AccountCred; revoked?: Revocations; root: string; pk: string; sign: (text: string) => Promise<string> };
export const socketText = (origin: string, challenge: string, root: string, pk: string, offer: import("./pqc.ts").PqOffer) =>
  JSON.stringify(["doroko-dashboard-v1", origin, challenge, root, pk, offer.mlkemPk, offer.x25519Pk, offer.nonce]);
export const requestText = (origin: string, nonce: string, root: string, pk: string, method: string, target: string, digest: string) =>
  JSON.stringify(["doroko-http-v1", origin, nonce, root, pk, method, target, digest]);

export async function signedRequest(req: Request, signer: BrowserSigner) {
  const { origin, pathname, search } = new URL(req.url);
  const challenge = await fetch(origin + "/api/identity/challenge", {
    method: "POST", credentials: "omit", headers: { origin, "content-type": "application/json" }, body: "{}"
  });
  if (!challenge.ok) throw new Error("Cannot obtain a request challenge");
  const { nonce } = await challenge.json();
  const hash = await crypto.subtle.digest("SHA-256", await req.clone().arrayBuffer());
  const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
  const { root, pk } = signer;
  const sig = await signer.sign(requestText(origin, nonce, root, pk, req.method, pathname + search, digest));
  req.headers.set("authorization", "Doroko " + [root, pk, nonce, sig].join("."));
  return req;
}

/**
 * How a device proves itself to the server: with its own key over the server's challenge, and the credential its account's root signed.
 * There is no password between them and the server looks nothing up. Without a credential it is a device being added, which the server
 * lets in only while it remembers the install token that device used (server/devices.ts).
 */
export type DeviceProof = { id: string; idpk: string; origin: string; sig: string; cred?: AccountCred };
export const deviceText = (purpose: string, origin: string, nonce: string, id: string, idpk: string) =>
  JSON.stringify(["doroko-device-v1", purpose, origin, nonce, id, idpk]);
/** A new device takes the id it made itself, with the one-time token from the install command. */
export const enrollPurpose = (tokenHash: string) => "enroll:" + tokenHash;
export const updatePurpose = (request: string, release: string) => `update:${request}:${release}`;
export function parseDeviceProof(v: unknown): DeviceProof | null {
  const p = v as Partial<DeviceProof> | null;
  if (!p || typeof p !== "object" || typeof p.id !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(p.id) || typeof p.idpk !== "string" || !/^[0-9a-f]{64}$/.test(p.idpk)
    || typeof p.origin !== "string" || p.origin.length > 300 || typeof p.sig !== "string" || !/^[0-9a-f]{128}$/.test(p.sig) || (p.cred !== undefined && !isAccountCred(p.cred))) return null;
  return { id: p.id, idpk: p.idpk, origin: p.origin, sig: p.sig, ...(p.cred ? { cred: p.cred } : {}) };
}
