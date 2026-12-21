export const identityText = (origin: string, nonce: string, root: string, pk: string) =>
  JSON.stringify(["doroko-session-v1", origin, nonce, root, pk]);
export const creationText = (origin: string, nonce: string, locator: string, wrapped: unknown, inbox: unknown) =>
  JSON.stringify(["doroko-create-v1", origin, nonce, locator, wrapped, inbox, null]);

export type BrowserSigner = { root: string; pk: string; sign: (text: string) => Promise<string> };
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
