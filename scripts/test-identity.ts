import { prepareIdentity } from "../web/accountkey.ts";
import { signedRequest, creationText, identityText } from "../shared/identity.ts";

const sign = async (key: CryptoKey, text: string) =>
  Buffer.from(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(text))).toString("hex");

export async function testIdentity(origin: string) {
  const { client, cred, setup, code } = await prepareIdentity("demo");
  const { root, locator, wrapped, inbox } = setup;
  const rootPk = cred.acct;
  const post = (action: string, body: unknown) => fetch(origin + "/api/identity/" + action, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  async function login(create = false) {
    const { nonce } = await (await post("challenge", {})).json();
    const sig = await sign(client.priv, identityText(origin, nonce, rootPk, cred.pk));
    const body = { rootPk, nonce, cred, sig, create: create ? {
      locator, wrapped, inbox, signature: await sign(root, creationText(origin, nonce, locator, wrapped, inbox))
    } : undefined };
    const response = await post("finish", body);
    if (!response.ok) throw new Error(await response.text());
    if (response.headers.has("set-cookie")) throw new Error("Unexpected cookie");
    const signer = { root: rootPk, pk: cred.pk, sign: (text: string) => sign(client.priv, text) };
    const request = (url: string, init?: RequestInit) => signedRequest(new Request(url, init), signer);
    const signedFetch = async (url: string, init?: RequestInit) => fetch(await request(url, init));
    return { signer, signedFetch, request, code, replay: () => post("finish", body) };
  }
  return { ...await login(true), login };
}
