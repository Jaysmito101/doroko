import { db } from "./db.ts";
import { config } from "./config.ts";
import { verifySig } from "../shared/account.ts";
import { requestText } from "../shared/identity.ts";

export type Session = { userId: string; principalId: string };
export const challenges = new Map<string, number>();

// Only registration accepts a new credential. All subsequent proofs require its
// registered public key and the account's latest revocation state.
export function authorized(root: string, pk: string): Session | null {
  const row = db.query<{ user_id: string }, [string, string]>(`
    SELECT a.user_id FROM account_keys a JOIN account_creds c ON a.user_id=c.user_id
    WHERE a.root_pk=? AND c.pk=? AND json_extract(c.cred, '$.kind')='client'
      AND NOT EXISTS (
      SELECT 1 FROM json_each(a.revoked, '$.revoked') WHERE value=c.pk
    )`).get(root, pk);
  return row ? { userId: row.user_id, principalId: pk } : null;
}

export async function authenticateRequest(req: Request) {
  const match = /^Doroko ([a-f0-9]{64})\.([a-f0-9]{64})\.([\w-]{43})\.([a-f0-9]{128})$/.exec(req.headers.get("authorization") ?? "");
  if (!match) return null;
  const root = match[1]!, pk = match[2]!, nonce = match[3]!, sig = match[4]!;
  const expiry = challenges.get(nonce);
  challenges.delete(nonce);
  if (!expiry || expiry <= Date.now()) return null;
  const { pathname, search } = new URL(req.url);
  const digest = new Bun.CryptoHasher("sha256").update(await req.clone().arrayBuffer()).digest("hex");
  const text = requestText(config.origin, nonce, root, pk, req.method, pathname + search, digest);
  return verifySig(pk, text, sig) ? authorized(root, pk) : null;
}

setInterval(() => {
  db.query("DELETE FROM enroll_tokens WHERE expires_at < ?").run(Date.now());
}, 60_000).unref();
